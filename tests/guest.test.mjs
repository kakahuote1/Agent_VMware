import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, link, symlink } from 'node:fs/promises';
import { Fault } from '../dist/common.js';
import { guestCall } from '../dist/guest/index.js';
import { CHUNK, sha, utf8 } from '../dist/guest/shared.js';
import { fileCall, hostPath } from '../dist/guest/files.js';
import { endpoint, frame, reply } from '../dist/guest/bridge.js';
import { command, linuxPath, sshOptions } from '../dist/guest/ssh.js';

const ctx=()=>({deadline:Date.now()+10000});
const profile={kind:"ssh",alias:"vm-linux",workspace:"/work space",hostRoot:""};
const remote="workspace:/文档.txt";
const failure=code=>e=>e instanceof Fault&&e.code===code;
async function fixture(t){
  await mkdir("tmp",{recursive:true});
  const root=await mkdtemp(path.resolve("tmp/guest-files-"));
  t.after(async()=>{await rm(root,{force:true,recursive:true})});
  return {...profile,hostRoot:root};
}
function fake(original){
  let stage=Buffer.alloc(0),saved=original;
  const calls=[];
  return {
    calls,get saved(){return saved},get stage(){return stage},
    async request(op,a){
      calls.push(op);
      if(op==="file.stat")return saved===undefined?{exists:false}:{exists:true,size:saved.length,directory:false,sha256:sha(saved)};
      if(op==="file.pending")return {offset:stage.length,sha256:sha(stage)};
      if(op==="file.write"){
        assert.equal(a.offset,stage.length);
        const b=Buffer.from(a.base64,"base64");assert.ok(b.length<=CHUNK);
        stage=Buffer.concat([stage,b]);
        return {offset:a.offset,bytes:b.length,nextOffset:stage.length};
      }
      if(op==="file.commit"){
        assert.equal(a.size,stage.length);assert.equal(a.sha256,sha(stage));
        assert.ok(saved===undefined||a.overwrite||a.expectedSha256===sha(saved));
        saved=stage;stage=Buffer.alloc(0);
        return {bytes:saved.length,size:saved.length,sha256:sha(saved)};
      }
      if(op==="file.abort"){stage=Buffer.alloc(0);return {removed:true}}
      if(op==="file.read"){
        const data=saved.subarray(a.offset,a.offset+a.maxBytes);
        return {offset:a.offset,base64:data.toString("base64"),bytes:data.length,size:saved.length,eof:a.offset+data.length===saved.length};
      }
      throw new Error("Unexpected mock call "+op);
    }
  };
}
test("K01 K02 alias required, no implicit host, strict host verification",async()=>{
  assert.throws(()=>sshOptions({...profile,alias:undefined}),failure("SSH_PROFILE"));
  assert.throws(()=>sshOptions({...profile,alias:"-option"}),failure("SSH_PROFILE"));
  assert.throws(()=>sshOptions({...profile,knownHosts:"relative-path"}),failure("SSH_PROFILE"));
  const options=sshOptions(profile);
  for(const needed of ["BatchMode=yes","StrictHostKeyChecking=yes","UpdateHostKeys=no","ForwardAgent=no","ClearAllForwardings=yes"])assert.ok(options.includes(needed));
  await assert.rejects(guestCall(profile,"connect",{sessionId:"invalid id"},ctx()),failure("INVALID_ARGUMENT"));
});
test("K01 K05 SSH command separates argv and validates identity before execution",async()=>{
  let count=0;
  const c={...ctx(),beforeDispatch:()=>count++};
  const r=await command(profile,{program:"echo",argv:["a b","a'b"],maxBytes:6},c,"machine-a","boot-a",
    async(exe,args,_context,o)=>{
      assert.equal(count,1);assert.equal(o.maxBytes,6);assert.match(exe,/ssh(\.exe)?$/);
      assert.equal(args.at(-2),profile.alias);
      assert.match(args.at(-1),/machine-a/);assert.match(args.at(-1),/boot-a/);
      assert.match(args.at(-1),/exec "\$@"/);assert.ok(args.at(-1).endsWith("'echo' 'a b' 'a'\\''b'"));
      return {code:0,stdout:"abc中",stderr:"",stdoutBytes:9,stderrBytes:0,truncated:true};
    });
  assert.equal(r.exitCode,0);assert.equal(r.stdoutBytes,9);assert.equal(r.truncated,true);
  assert.equal(count,1);
});
test("K05 cancellation, transport loss, timeout and unknown outcomes never replay",async()=>{
  for(const run of [async()=>{throw new Fault("TIMEOUT","timeout")},async()=>({code:255}),async()=>({code:-1})]){
    let calls=0;
    await assert.rejects(command(profile,{program:"true"},ctx(),"m","b",async()=>{calls++;return run()}),failure("EFFECT_UNVERIFIED"));
    assert.equal(calls,1);
  }
  await assert.rejects(command(profile,{program:"false"},ctx(),"m","b",async()=>({code:7})),failure("GUEST_FAILED"));
  await assert.rejects(command(profile,{program:"true"},{deadline:0},"m","b"),failure("TIMEOUT"));
  await assert.rejects(guestCall(profile,"job.cancel",{sessionId:"s"},ctx()),failure("JOB_RECEIPT_UNAVAILABLE"));
  await assert.rejects(guestCall(profile,"guest.operation",{sessionId:"s"},ctx()),failure("JOB_RECEIPT_UNAVAILABLE"));
});
test("K03 E06 E07 UTF-8 pagination preserves character boundaries, byte offsets and EOF",async()=>{
  const f=fake(Buffer.from("abc中xyz"));
  for(const n of [3,4,5,6,7,8,9]){
    let offset=0,total="";
    do{
      const v=await fileCall(profile,"file.read",{path:remote,offset,maxBytes:n},ctx(),f.request);
      total+=v.text;assert.equal(Buffer.byteLength(total),v.nextOffset);
      assert.equal(v.truncated,!v.eof);assert.equal(v.eof,v.nextOffset===9);
      offset=v.nextOffset;
    }while(offset<9);
    assert.equal(total,"abc中xyz");
  }
  assert.throws(()=>utf8(Buffer.from([0xe4]),true),failure("READ_LIMIT_TOO_SMALL"));
  assert.throws(()=>utf8(Buffer.from([255]),false),failure("INVALID_UTF8"));
  const r=await fileCall(profile,"file.read",{path:remote,offset:9},ctx(),f.request);
  assert.equal(r.eof,true);assert.equal(r.bytes,0);
});
test("K04 K06 validate overwrite and staged bytes before committing",async()=>{
  const f=fake(Buffer.from("original"));
  const a={path:remote,text:"replacement"};
  let count=0;
  const c={...ctx(),beforeDispatch:()=>count++};
  await assert.rejects(fileCall(profile,"file.write",a,c,f.request),failure("VERSION_CONFLICT"));
  await assert.rejects(fileCall(profile,"file.write",{...a,expectedSha256:"1".repeat(64)},c,f.request),failure("VERSION_CONFLICT"));
  assert.equal(count,0);
  await assert.rejects(fileCall(profile,"file.write",{...a,overwrite:true},c,async(op,data)=>{
    const r=await f.request(op,data);if(op==="file.write")r.nextOffset++;
    return r;
  }),failure("TRANSFER_INCOMPLETE"));
  assert.equal(count,1);
  assert.equal(f.saved.toString(),"original");assert.equal(f.stage.length,0);
  const ok=await fileCall(profile,"file.write",{...a,expectedSha256:sha("original")},c,f.request);
  assert.equal(ok.verified,true);assert.equal(f.saved.toString(),"replacement");
});
test("K06 POSIX paths are independent of host OS, no traversal or alternate streams",async()=>{
  assert.equal(linuxPath(profile,"workspace:/子目录/file"),"/work space/子目录/file");
  for(const path of ["C:/temp","/etc","workspace:/x/../y","workspace:/a//b","workspace:/a:b","workspace:/a\\b","workspace:/.avm-private","workspace:/../x"]){
    assert.throws(()=>linuxPath(profile,path),failure("PATH_DENIED"));
  }
  const f=fake();
  await assert.rejects(fileCall(profile,"file.write",{path:remote,text:"a".repeat(CHUNK+1)},ctx(),f.request),failure("INVALID_CONTENT"));
  await assert.rejects(fileCall({...profile,maxTransferBytes:1},"file.write",{path:remote,text:"ab"},ctx(),f.request),failure("INVALID_ARGUMENT"));
  assert.deepEqual(f.calls,[]);
});
test("W01 W02 E12 E13 explicit endpoint isolation, no discovery or credential fallback",async()=>{
  for(const suffix of [2,249,250,254]){
    const p={kind:"bridge",host:"192.168.99."+suffix,port:9443};
    assert.deepEqual(endpoint(p),{host:p.host,port:p.port});
    assert.throws(()=>endpoint({...p,host:undefined}),failure("ENDPOINT_DENIED"));
    assert.throws(()=>endpoint({...p,host:"vm.invalid"}),failure("ENDPOINT_DENIED"));
    await assert.rejects(guestCall({...p,serverSha256:sha("test")},"command",{sessionId:"s",expectedIdentity:"other"},ctx()),failure("IDENTITY_CHANGED"));
    await assert.rejects(guestCall({...p,kind:"bridge-v2"},"command",{},ctx()),failure("UPGRADE_REQUIRED"));
  }
});
test("W03 E08 E09 HTTP-style success cannot mask business failure",()=>{
  const r={v:3,id:"one",ok:true,result:{exitCode:7}};
  assert.throws(()=>reply(r,"command","one"),failure("GUEST_FAILED"));
  assert.throws(()=>reply({...r,result:{ok:false}},"gui.launch","one"),failure("GUEST_FAILED"));
  assert.throws(()=>reply({...r,result:{timedOut:true}},"command","one"),failure("EFFECT_UNVERIFIED"));
  assert.throws(()=>reply({...r,ok:false,code:"COMMAND_FAILED"},"command","one"),failure("COMMAND_FAILED"));
  assert.throws(()=>reply(r,"command","two"),failure("PROTOCOL_MISMATCH"));
  assert.throws(()=>reply({...r,v:2},"command","one"),failure("PROTOCOL_MISMATCH"));
  assert.equal(reply({...r,result:{exitCode:0}},"command","one").exitCode,0);
});
test("W04 W05 E10 zero-byte input is valid, missing/ambiguous data rejected",async()=>{
  assert.throws(()=>frame({data:"x".repeat(1048576)}),failure("FRAME_LIMIT"));
  const b=frame({text:"中文"});assert.equal(b.readUInt32BE(),b.length-4);
  for(const arg of [{text:""},{base64:""}]){
    const f=fake();const v=await fileCall(profile,"file.write",{path:remote,...arg},ctx(),f.request);
    assert.equal(v.bytes,0);assert.equal(v.sha256,sha(""));assert.equal(v.verified,true);assert.equal(f.saved.length,0);
  }
  for(const arg of [{},{text:"",base64:""},{base64:"abcd="},{base64:"&&"}]){
    await assert.rejects(fileCall(profile,"file.write",{path:remote,...arg},ctx(),fake().request),failure("INVALID_CONTENT"));
  }
});
test("W06 E11 malformed lengths, checksum and offset preserve old destination",async t=>{
  const p=await fixture(t);
  const target=path.join(p.hostRoot,"old.bin");
  await writeFile(target,"original");
  for(const corrupt of [v=>v.bytes++,v=>v.offset++,v=>v.size++,v=>v.eof=false,v=>v.base64=Buffer.from("wrong").toString("base64")]){
    const f=fake(Buffer.from("right"));
    await assert.rejects(fileCall(p,"file.download",{path:remote,hostPath:"old.bin",overwrite:true},ctx(),async(op,a)=>{
      const v=await f.request(op,a);if(op==="file.read")corrupt(v);return v;
    }),failure("TRANSFER_INCOMPLETE"));
    assert.equal(await readFile(target,"utf8"),"original");
    assert.deepEqual(await readdir(p.hostRoot),["old.bin"]);
  }
});
test("W06 K04 K06 read-write round trips at boundaries with bounded buffers",async t=>{
  const p=await fixture(t);
  const source=path.join(p.hostRoot,"子 目录-文件.bin"),target=path.join(p.hostRoot,"target.bin");
  for(const size of [0,1,CHUNK-1,CHUNK,CHUNK+1,2*CHUNK+5]){
    const data=randomBytes(size),f=fake();
    await writeFile(source,data);
    const up=await fileCall(p,"file.upload",{hostPath:source,path:remote},ctx(),f.request);
    assert.equal(up.bytes,size);assert.equal(up.sha256,sha(data));
    const down=await fileCall(p,"file.download",{hostPath:"target.bin",path:remote,overwrite:true},ctx(),f.request);
    assert.equal(down.sha256,up.sha256);assert.equal(down.bytes,size);
    assert.deepEqual(await readFile(target),data);
    assert.equal(f.calls.filter(o=>o==="file.write").length,Math.max(1,Math.ceil(size/CHUNK)));
  }
});
test("K06 W06 resume both directions with source prefix and final hash verification",async t=>{
  const p=await fixture(t);const f=fake();
  const args={hostPath:"payload.bin",path:remote,sessionId:"test",transferId:"transfer-1"};
  const original=randomBytes(CHUNK+100);
  const source=path.join(p.hostRoot,args.hostPath);
  await writeFile(source,original);
  const failSecond=(op,a)=>{
    if(a.offset===CHUNK)throw new Fault("TIMEOUT","test");
    return f.request(op,a);
  };
  await assert.rejects(fileCall(p,"file.upload",args,ctx(),failSecond),failure("TIMEOUT"));
  assert.equal(f.saved,undefined);
  await writeFile(source,Buffer.alloc(original.length));
  await assert.rejects(fileCall(p,"file.upload",args,ctx(),f.request),failure("SOURCE_CHANGED"));
  await writeFile(source,original);
  assert.equal((await fileCall(p,"file.upload",args,ctx(),f.request)).resumedBytes,CHUNK);
  await rm(source);
  await assert.rejects(fileCall(p,"file.download",args,ctx(),failSecond),failure("TIMEOUT"));
  assert.equal((await fileCall(p,"file.download",args,ctx(),f.request)).resumedBytes,CHUNK);
  assert.deepEqual(await readFile(source),original);
});
test("K06 W06 deny host path traversal, junction and multiple hard links",async t=>{
  const p=await fixture(t);
  for(const target of ["../x","con.txt","foo.","bad:stream","./foo","/outside.txt",".avm-task.part"]){
    await assert.rejects(hostPath(p,target),failure("PATH_DENIED"));
  }
  const original=path.join(p.hostRoot,"primary");
  await writeFile(original,"data");
  try {
    await link(original,path.join(p.hostRoot,"alias"));
    await assert.rejects(hostPath(p,"alias"),failure("PATH_DENIED"));
  }catch(e){
    if(!["EPERM","EACCES","ENOTSUP"].includes(e.code))throw e;
    t.diagnostic("Host policy forbids creating the hard-link fixture");
  }
  const sub=path.join(p.hostRoot,"inner");await mkdir(sub);
  try {
    await symlink(sub,path.join(p.hostRoot,"sub"),"junction");
    await assert.rejects(hostPath(p,"sub/file"),failure("PATH_DENIED"));
  }catch(e){
    if(!["EPERM","EACCES","ENOTSUP"].includes(e.code))throw e;
    t.diagnostic("Host policy forbids creating the junction fixture");
  }
});
