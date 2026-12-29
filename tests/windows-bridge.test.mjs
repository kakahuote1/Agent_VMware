import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {spawn,spawnSync} from "node:child_process";
import {randomBytes,randomUUID,X509Certificate,createHash} from "node:crypto";
import {once} from "node:events";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {mkdir,mkdtemp,readFile,writeFile,readdir,rm} from "node:fs/promises";
import {guestCall} from "../dist/guest/index.js";

const root=fileURLToPath(new URL("../",import.meta.url));
const guest=path.join(root,"guest","windows");
const windows=process.platform==="win32";
const invoke=(exe,args,work,fail=false)=>{
  const result=spawnSync(exe,args,{encoding:"utf8",timeout:20000,windowsHide:true,cwd:work,env:{...process.env,TEMP:work,TMP:work}});
  assert.ifError(result.error);
  if(fail)assert.notEqual(result.status,0);
  else assert.equal(result.status,0,result.stdout+result.stderr);
  return result.stdout;
};
const ps=(work,script,args,fail)=>invoke("powershell.exe",["-NoLogo","-NoProfile","-NonInteractive","-File",script,...args],work,fail);
async function sandbox(t) {
  const tmp=path.join(root,"tmp");
  await mkdir(tmp,{recursive:true});
  const work=await mkdtemp(path.join(tmp,"windows-"));
  assert.equal(path.dirname(work),tmp);
  t.after(()=>rm(work,{recursive:true,force:true,maxRetries:4}));
  return work;
}
async function compile(work) {
  const cs=[];
  for(const parent of [guest,path.join(guest,"tests")]){
    for(const name of await readdir(parent))if(name.endsWith(".cs"))cs.push(path.join(parent,name));
  }
  const exe=path.join(work,"WindowsTests.exe");
  invoke(path.join(process.env.WINDIR,"Microsoft.NET","Framework64","v4.0.30319","csc.exe"),
    ["/nologo","/define:TESTING","/utf8output","/codepage:65001","/warnaserror+","/main:AgentVMware.Offline","/r:System.Web.Extensions.dll",
      "/lib:"+path.join(process.env.WINDIR,"Microsoft.NET","Framework64","v4.0.30319","WPF"),
      "/r:System.Drawing.dll","/r:System.Security.dll","/r:WindowsBase.dll","/r:UIAutomationClient.dll","/r:UIAutomationTypes.dll","/out:"+exe,...cs],work);
  return exe;
}
test("W01–W12 W14–W18 W20 C# protocol, background processes, desktop policy and message-only Edit",{skip:!windows},async t=>{
  const work=await sandbox(t);
  const log=invoke(await compile(work),["unit",path.join(work,"offline")],work);
  assert.equal(log.split("PASS").length-1,11,log);
  assert.match(log,/W20 message-only Edit caret, selection and clearing PASS/);
  assert.match(log,/GUI fixed arguments authorization and configuration binding PASS/);
  for(let i=1;i<=18;i++)if(i!==13)assert.match(log,new RegExp("W"+String(i).padStart(2,"0")));
});
test("W19 offline upgrade checks, fixed firewall path and real file rollback",{skip:!windows},async t=>{
  const work=await sandbox(t);
  assert.match(ps(work,path.join(guest,"tests","Upgrade.ps1"),[]),/W19 upgrade policy and task rollback PASS/);
});
test("W10–W13 media hashes, tamper detection and refusal to replace previous builds",{skip:!windows},async t=>{
  const work=await sandbox(t),out=path.join(work,"新版 目录");
  const build=path.join(guest,"build.ps1");
  ps(work,build,["-OutDir",out]);
  const verify=path.join(out,"install.ps1");
  ps(work,verify,["-VerifyMedia"]);
  const manifest=JSON.parse(await readFile(path.join(out,"manifest.json"),"utf8"));
  assert.equal(manifest.protocol,3);
  assert.equal(manifest.version,"1.1.0");
  const platform=spawnSync("powershell.exe",["-NoLogo","-NoProfile","-NonInteractive","-File",verify,"-Preflight"],
    {cwd:work,encoding:"utf8",timeout:10000,windowsHide:true,env:{...process.env,TEMP:work,TMP:work}});
  assert.ifError(platform.error);
  if(platform.status===0)assert.match(platform.stdout,/Platform, account and media passed/);
  else assert.match(platform.stderr,/dedicated non-elevated standard account/);
  const example=JSON.parse(await readFile(path.join(out,"programs.example.json"),"utf8"));
  assert.deepEqual(example.programs.ipconfig.argumentSets,[[],["/all"]]);
  const defaults=JSON.parse(await readFile(path.join(out,"config.example.json"),"utf8"));
  assert.deepEqual(defaults.programs,{});
  assert.deepEqual(defaults.apps,{});
  const image=await readFile(path.join(out,"AgentVMware.Bridge.exe"));
  assert.ok(/requestedExecutionLevel\s+level=["']asInvoker["']/.test(image.toString("latin1")),"Require an asInvoker executable");
  const bad=path.join(work,"empty-config.json");
  await writeFile(bad,"{}");
  const check=spawnSync(path.join(out,"AgentVMware.Bridge.exe"),["check",bad],{windowsHide:true,timeout:10000,encoding:"utf8"});
  assert.ifError(check.error);
  assert.equal(check.status,2,check.stderr);
  assert.match(check.stderr.trim(),/^(INVALID_ARGUMENT|STANDARD_ACCOUNT_REQUIRED)$/);
  t.diagnostic("Packaged check with empty configuration: "+check.stderr.trim());
  assert.equal(manifest.interactiveLauncher,true);
  assert.ok(manifest.files.some(f=>f.name==="interactive.ps1"));
  assert.ok(manifest.files.some(f=>f.name==="update.ps1"));
  assert.ok(!manifest.files.some(f=>/\.(pem|pfx|key|cer|p12|token|xml)$/i.test(f.name)));
  const marker=path.join(out,"watchdog.ps1");
  await writeFile(marker,"# tampered test content");
  ps(work,verify,["-VerifyMedia"],true);
  ps(work,build,["-OutDir",out],true);
  assert.equal(await readFile(marker,"utf8"),"# tampered test content");
  const core=path.join(work,"core");
  ps(work,build,["-OutDir",core,"-CoreOnly"]);
  ps(work,path.join(core,"install.ps1"),["-VerifyMedia"]);
  assert.ok(!(await readdir(core)).includes("interactive.ps1"));
  assert.ok(!(await readdir(core)).includes("update.ps1"));
});
async function cert(work,name) {
  const prefix=name+"-"+randomUUID();
  const key=path.join(work,prefix+".key");
  const pem=path.join(work,prefix+".pem");
  invoke("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-subj","/CN=localhost",
    "-addext","extendedKeyUsage="+name+"Auth","-days","1","-keyout",key,"-out",pem],work);
  const leaf=new X509Certificate(await readFile(pem));
  return {key,pem,pin:createHash("sha256").update(leaf.raw).digest("hex")};
}
test("W01 W03–W07 W11 real disposable loopback mTLS to C# guest",{
  skip:!windows || process.env.AGENT_VMWARE_TEST_LOOPBACK!=="1",timeout:45000
},async t=>{
  const work=await sandbox(t);
  const exe=await compile(work);
  const server=await cert(work,"server");
  const client=await cert(work,"client");
  const pfx=path.join(work,"server.pfx");
  invoke("openssl",["pkcs12","-export","-in",server.pem,"-inkey",server.key,
    "-out",pfx,"-passout","pass:","-keypbe","PBE-SHA1-3DES","-certpbe","PBE-SHA1-3DES","-macalg","sha1"],work);
  const child=spawn(exe,["loopback",path.join(work,"guest"),pfx,client.pin],
    {cwd:work,windowsHide:true,stdio:["pipe","pipe","pipe"],env:{...process.env,TEMP:work,TMP:work}});
  const stopped=once(child,"exit");
  let log="";
  child.stderr.setEncoding("utf8").on("data",chunk=>log+=chunk);
  const lines=createInterface({input:child.stdout});
  try {
    const [line]=await Promise.race([once(lines,"line",{signal:AbortSignal.timeout(8000)}),stopped.then(()=>{throw Error("Bridge stopped "+log)})]);
    const port=Number(line);
    assert.ok(Number.isInteger(port)&&port>0);
    const p={kind:"bridge",workspace:"workspace:/",hostRoot:work,host:"127.0.0.1",port,serverSha256:server.pin,certFile:client.pem,keyFile:client.key};
    const sessionId=randomUUID();
    let expectedIdentity;
    const run=(op,a={})=>guestCall(p,op,{sessionId,expectedIdentity,operationId:randomUUID(),...a},{deadline:Date.now()+8000});
    const info=await run("connect");
    expectedIdentity=info.identity;
    assert.equal(info.version,3);
    assert.equal(info.ready,true);
    const untrusted=await cert(work,"client");
    await assert.rejects(guestCall({...p,certFile:untrusted.pem,keyFile:untrusted.key},"connect",
      {sessionId:randomUUID()},{deadline:Date.now()+8000}),e=>["BRIDGE_UNAVAILABLE","BRIDGE_DISCONNECTED"].includes(e.code));
    assert.equal((await run("file.stat",{path:"workspace:/"})).directory,true);
    await assert.rejects(run("command",{program:"fail",argv:["fail"]}),{code:"COMMAND_FAILED"});
    assert.ok(["job.start","job.status","job.cancel"].every(op=>info.capabilities.includes(op)));
    assert.ok(!info.capabilities.some(op=>op.startsWith("desktop.")));
    await assert.rejects(run("desktop.observe",{launchId:randomUUID()}),{code:"INTERACTIVE_SESSION_REQUIRED"});
    const job=await run("job.start",{program:"wait",argv:["wait"],durationMs:10000});
    const targetOperationId=job.jobId;
    assert.equal((await run("job.status",{targetOperationId})).state,"running");
    assert.equal((await run("job.cancel",{targetOperationId})).phase,"cancel_requested");
    const completion=async jobId=>{
      for(let count=0;count<70;count++){
        const status=await run("job.status",{targetOperationId:jobId});
        if(status.state!=="running")return status;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      assert.fail("No terminal state");
    };
    assert.equal((await completion(targetOperationId)).state,"cancelled");
    const expired=await completion((await run("job.start",{program:"wait",argv:["wait"],durationMs:1000})).jobId);
    assert.equal(expired.state,"timed_out");
    assert.equal(expired.timedOut,true);
    await assert.rejects(run("bridge.maintenance",{seconds:10}),{code:"ADMIN_REQUIRED"});
    const filename="workspace:/空 文件.txt";
    const empty=await run("file.write",{path:filename,text:""});
    assert.equal(empty.bytes,0);
    assert.equal((await run("file.read",{path:filename})).text,"");
    const binary=randomBytes(2*262144+17);
    await writeFile(path.join(work,"in.bin"),binary);
    assert.equal((await run("file.upload",{path:filename,hostPath:"in.bin",expectedSha256:empty.sha256})).bytes,binary.length);
    assert.ok((await run("file.download",{path:filename,hostPath:"out.bin"})).verified);
    assert.deepEqual(await readFile(path.join(work,"out.bin")),binary);
    await run("disconnect");
    await assert.rejects(run("file.stat",{path:filename}),{code:"SESSION_EXPIRED"});
    const fresh=randomUUID();
    const second=await run("connect",{sessionId:fresh,waitForReady:true});
    assert.deepEqual(second.readiness,{attempts:1,stage:"ready"});
    assert.equal(second.instanceId,info.instanceId);
    assert.equal((await run("file.stat",{sessionId:fresh,path:"workspace:/"})).directory,true);
    await run("disconnect",{sessionId:fresh});
    p.serverSha256=client.pin;
    await assert.rejects(run("connect"),{code:"IDENTITY_CHANGED"});
  } catch(err){await new Promise(r=>setTimeout(r,200));if(log) t.diagnostic(log); throw err;}
  finally {
    lines.close();child.stdin.end();
    const force=setTimeout(()=>child.kill(),5000);
    try{const [status]=await stopped;assert.equal(status,0,log)}finally{clearTimeout(force)}
  }
});
