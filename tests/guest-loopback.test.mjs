import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile, readFile, open,stat } from 'node:fs/promises';
import { randomBytes, randomUUID,createHash } from 'node:crypto';
import {setTimeout as delay} from "node:timers/promises";
import { performance } from 'node:perf_hooks';
import { closeSSH,guestCall } from '../dist/guest/index.js';
import { CHUNK } from '../dist/guest/shared.js';

// Uses the real system SSH client. No system sshd, user SSH config, third-party host
// or external network is used. The guest has no executor, only deterministic replies.
const gib=process.env.AGENT_VMWARE_TEST_LARGE==="1GiB";
const large=gib||process.env.AGENT_VMWARE_TEST_LARGE==="1";
const transferBudget=gib?300000:40000;
class PatternFile {
  constructor(seed){this.seed=seed;this.length=0;this.hash=createHash("sha256")}
  append(b){
    assert.equal(b.length,this.seed.length);
    assert.equal(b.equals(this.seed),true);
    this.length+=b.length;this.hash.update(b);
  }
  subarray(start,end){
    return this.seed.subarray(start%this.seed.length,Math.min(start%this.seed.length+end-start,this.seed.length));
  }
}
function serveFiles(stream,data,simulation){
  let seq=0;const handles=new Map();
  const ok=id=>stream.status(id,0);
  const attr=file=>({size:file.length,mode:0o100600,uid:1000,gid:1000,atime:1,mtime:1});
  stream.on("LSTAT",(id,name)=>{
    if(name==="/workspace")return stream.attrs(id,{...attr(""),mode:0o40700});
    const b=data.get(name);
    if(!b)return stream.status(id,2);
    stream.attrs(id,attr(b));
  });
  stream.on("OPEN",(id,name,flags)=>{
    if(flags&8){
      if(!name.startsWith("/workspace/.avm-")||data.has(name))return stream.status(id,3);
      data.set(name,simulation.seed?new PatternFile(simulation.seed):Buffer.alloc(0));
    }
    if(!data.has(name))return stream.status(id,2);
    const h=String(++seq);handles.set(h,name);
    stream.handle(id,Buffer.from(h));
  });
  stream.on("READ",(id,h,start,count)=>{
    const b=data.get(handles.get(h.toString()));
    if(!b||start>=b.length)return stream.status(id,1);
    stream.data(id,b.subarray(start,start+count));
  });
  stream.on("WRITE",(id,h,start,content)=>{
    const name=handles.get(h.toString()),b=data.get(name);
    if(!b||!name.startsWith("/workspace/.avm-")||start!==b.length)return stream.status(id,4);
    if(b instanceof PatternFile)b.append(content);
    else data.set(name,Buffer.concat([b,content]));
    ok(id);
  });
  stream.on("CLOSE",(id,h)=>{handles.delete(h.toString());ok(id)});
  stream.on("RENAME",(id,from,to)=>{
    if(!from.startsWith("/workspace/.avm-")||!to.startsWith("/workspace/")||data.has(to))return stream.status(id,3);
    data.set(to,data.get(from));data.delete(from);ok(id);
  });
  stream.on("OPENDIR",(id,name)=>{
    if(name!=="/workspace")return stream.status(id,2);
    const h=String(++seq);handles.set(h,true);stream.handle(id,Buffer.from(h));
  });
  stream.on("READDIR",(id,h)=>{
    if(!handles.get(h.toString()))return stream.status(id,1);
    handles.set(h.toString(),false);
    stream.name(id,[...data].filter(([file])=>file.startsWith("/workspace/"))
      .map(([file,b])=>({filename:file.slice(11),longname:"",attrs:attr(b)})));
  });
}
if(process.env.AGENT_VMWARE_TEST_LOOPBACK==="1")test("K01-K06 actual OpenSSH + disposable loopback SSH2/SFTP server", {timeout:gib?670000:large?110000:60000},async t=>{
  const {Server,utils}=(await import("ssh2")).default;
  const host=utils.generateKeyPairSync("ed25519");
  let user;
  const data=new Map([["/etc/machine-id",Buffer.from("0123456789abcdef".repeat(2))],
    ["/proc/sys/kernel/random/boot_id",Buffer.from(randomUUID())],["/workspace/text",Buffer.from("abc中xyz")]]);
  const clients=new Set(),simulation={};
  let authenticated=0,execs=0;
  const server=new Server({hostKeys:[host.private]},connection=>{
    clients.add(connection);
    connection.on("error",()=>{}).on("close",()=>clients.delete(connection));
    connection.on("authentication",r=>{
      if(r.method!=="publickey"||r.username!=="fixture"||r.key.algo!==user.type||
        !r.key.data.equals(user.getPublicSSH())||r.signature&&user.verify(r.blob,r.signature,r.hashAlgo)!==true)
        return r.reject(["publickey"]);
      r.accept();
    }).on("ready",()=>{
      authenticated++;
      connection.on("session",accept=>{
        const session=accept();
        session.on("sftp",accept=>serveFiles(accept(),data,simulation));
        session.on("exec",(accept,_reject,info)=>{
          execs++;
          const s=accept();
          if(info.command.includes("dummy-failure")){s.exit(7);s.end();return}
          s.write("abc中xyz");s.stderr.write("123456");s.exit(0);s.end();
        });
      });
    });
  });
  await mkdir("tmp",{recursive:true});
  const dir=await mkdtemp(path.resolve("tmp/ssh-fixture-"));
  t.after(async()=>{
    closeSSH();
    for(const c of clients)c.end();
    server.close();
    await rm(dir,{force:true,recursive:true,maxRetries:3});
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const privateFile=path.join(dir,"identity");
  const keygen=spawnSync("ssh-keygen",["-q","-t","ed25519","-C","loopback","-N","","-f",privateFile],
    {encoding:"utf8",windowsHide:true,timeout:5000});
  assert.equal(keygen.status,0,"Cannot generate a disposable SSH client identity");
  if(process.platform==="win32"){
    // Windows OpenSSH rejects inherited broad ACLs, regardless of POSIX mode.
    const me=spawnSync("whoami",["/user","/fo","csv","/nh"],{encoding:"utf8",windowsHide:true,timeout:5000});
    const sid=me.stdout.match(/S-1-[\d-]+/i)?.[0];assert.ok(sid);
    const acl=spawnSync("icacls",[privateFile,"/inheritance:r","/grant:r","*"+sid+":(F)"],
      {encoding:"utf8",windowsHide:true,timeout:5000});
    assert.equal(acl.status,0,"Could not restrict the disposable test key");
  }
  user=utils.parseKey(await readFile(privateFile+".pub"));
  const conf=path.join(dir,"ssh_config"),known=path.join(dir,"known_hosts");
  const port=server.address().port;
  const knownHost=key=>writeFile(known,"[127.0.0.1]:"+port+" "+key.public.trim()+"\n");
  await knownHost(host);
  await writeFile(conf,["Host fixture"," HostName 127.0.0.1"," Port "+port," User fixture",
    " IdentitiesOnly yes"," IdentityAgent none",' IdentityFile "'+privateFile.replaceAll("\\","/")+'"',""].join("\n"));
  const p={kind:"ssh",alias:"fixture",workspace:"/workspace",hostRoot:dir,sshConfig:conf,knownHosts:known};
  let sessionId=randomUUID();
  let expectedIdentity;
  const call=(op,args={},budget=10000)=>guestCall(p,op,{...args,sessionId,expectedIdentity},{deadline:Date.now()+budget});
  const start=performance.now();
  const ready=await call("connect");
  const cold=performance.now()-start;
  expectedIdentity=ready.identity;
  assert.equal(ready.ready,true);assert.match(ready.binding,/^[a-f0-9]{64}$/);
  assert.ok(ready.capabilities.includes("file.upload"));
  const samples=[],cpu0=process.cpuUsage(),rss0=process.memoryUsage.rss();
  let peak=rss0;
  for(let i=0;i<100;i++){
    const before=performance.now();
    const v=await call("file.read",{path:"workspace:/text",maxBytes:4});
    samples.push(performance.now()-before);
    peak=Math.max(peak,process.memoryUsage.rss());
    assert.equal(v.text,"abc");assert.equal(v.nextOffset,3);
    assert.equal(v.transport.reused,true);assert.equal(v.transport.handshakes,1);
  }
  const cpu=process.cpuUsage(cpu0);
  t.diagnostic("Loopback only: cold connect "+cold.toFixed(1)+"ms, 100 warm reads p95 "+
    samples.sort((a,b)=>a-b)[94].toFixed(1)+"ms, one authenticated SFTP transport; client + fixture CPU "+
    ((cpu.user+cpu.system)/1000).toFixed(1)+"ms, peak RSS "+(peak/1048576).toFixed(1)+" MiB");
  assert.equal(authenticated,1);
  const input=randomBytes(CHUNK+37);
  const remote="workspace:/中文 测试.bin";
  await writeFile(path.join(dir,"in.bin"),input);
  const up=await call("file.upload",{path:remote,hostPath:"in.bin"});
  assert.equal(up.bytes,input.length);
  assert.equal((await call("file.stat",{path:remote})).exists,true);
  const down=await call("file.download",{path:remote,hostPath:"out.bin"});
  assert.equal(up.sha256,down.sha256);assert.deepEqual(await readFile(path.join(dir,"out.bin")),input);
  assert.equal((await call("file.write",{path:"workspace:/empty",text:""})).bytes,0);
  const names=await call("files",{limit:2});
  assert.equal(names.entries.length,2);assert.equal(names.nextCursor,2);
  if(large){
    const seed=randomBytes(32768),size=(gib?1024:100)*1024*1024;
    const disk=path.join(dir,"bulk.bin");
    const file=await open(disk,"wx");
    const h=createHash("sha256");
    try{
      for(let at=0;at<size;at+=seed.length){
        await file.write(seed);h.update(seed);
      }
    }finally{await file.close()}
    simulation.seed=seed;
    const checksum=h.digest("hex");
    const bulk={hostPath:"bulk.bin",path:"workspace:/bulk.bin"};
    const begin=performance.now(),mem=process.memoryUsage.rss(),cpuStart=process.cpuUsage();
    let maxRSS=mem;
    const sample=setInterval(()=>{maxRSS=Math.max(maxRSS,process.memoryUsage.rss())},50);
    try{
      const upload=await call("file.upload",bulk,transferBudget);
      const middle=performance.now();
      assert.equal(upload.bytes,size);assert.equal(upload.sha256,checksum);
      assert.equal(data.get("/workspace/bulk.bin").hash.digest("hex"),checksum);
      const downloaded=await call("file.download",{...bulk,hostPath:"returned.bin"},transferBudget);
      const end=performance.now(),cpu=process.cpuUsage(cpuStart);
      assert.equal(downloaded.bytes,size);assert.equal(downloaded.sha256,checksum);
      const dest=path.join(dir,"returned.bin");
      assert.equal((await stat(dest)).size,size);
      const returned=createHash("sha256");
      const fd=await open(dest,"r");
      try{for await(const chunk of fd.createReadStream())returned.update(chunk)}
      finally{await fd.close()}
      assert.equal(returned.digest("hex"),checksum);
      t.diagnostic((size/1048576)+" MiB transfer verified: bytes "+size+", SHA-256 "+checksum+", up "+
        (middle-begin).toFixed(0)+"ms, down "+(end-middle).toFixed(0)+"ms, in-process fixture + client CPU "+
        ((cpu.user+cpu.system)/1000).toFixed(0)+"ms, sampled RSS increase "+((maxRSS-mem)/1048576).toFixed(1)+" MiB");
    }finally{clearInterval(sample);delete simulation.seed}
    await call("disconnect");
    const first=performance.now();
    for(let j=0;j<100;j++){
      sessionId=randomUUID();expectedIdentity=undefined;
      expectedIdentity=(await call("connect")).identity;
      assert.equal((await call("file.read",{path:"workspace:/text"})).text,"abc中xyz");
      await call("disconnect");
    }
    const children=()=>process.getActiveResourcesInfo().filter(n=>n.toLowerCase()==="processwrap").length;
    for(let i=0;i<50&&(clients.size||children());i++)await delay(50);
    assert.equal(clients.size,0);assert.equal(children(),0);
    t.diagnostic("100 connect/read/disconnect cycles completed in "+(performance.now()-first).toFixed(0)+"ms; no open test connections or child process handles");
    sessionId=randomUUID();expectedIdentity=undefined;
    expectedIdentity=(await call("connect")).identity;
  }
  const r=await call("command",{program:"dummy-result",maxBytes:4});
  assert.equal(r.stdout,"abc");assert.equal(r.truncated,true);assert.equal(r.stdoutBytes,9);
  await assert.rejects(call("command",{program:"dummy-failure"}),{code:"GUEST_FAILED"});
  assert.equal(execs,2);
  data.set("/proc/sys/kernel/random/boot_id",Buffer.from(randomUUID()));
  await assert.rejects(call("file.write",{path:"workspace:/untouched",text:"no"}),{code:"IDENTITY_CHANGED"});
  assert.equal(data.has("/workspace/untouched"),false);
  await call("disconnect");
  await knownHost(utils.generateKeyPairSync("ed25519"));
  expectedIdentity=undefined;
  await assert.rejects(call("connect"),{code:"IDENTITY_CHANGED"});
});
