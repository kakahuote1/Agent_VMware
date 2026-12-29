import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as tick,setTimeout as sleep} from "node:timers/promises";
import {Fault,execFileBounded} from "../dist/common.js";
import {linuxJobs,closeLinuxJobs} from "../dist/guest/linux-jobs.js";

const ctx=()=>({deadline:Date.now()+8000});
const session={sessionId:"session1",expectedIdentity:"a".repeat(64)};
const job={...session,operationId:"one",program:"/bin/echo",argv:["a'b","中文","$(unused)"]};
const ref={...session,targetOperationId:job.operationId};
const status=(target=ref)=>linuxJobs("job.status",target,ctx());
const failure=code=>e=>e instanceof Fault&&e.code===code;
test.afterEach(()=>closeLinuxJobs());

function channel(){
  let resolve,reject;
  const result=new Promise((ok,no)=>{resolve=ok;reject=no});
  const c={calls:[],resolve,reject};
  c.run=async(program,argv,context,options)=>{
    await context.beforeDispatch?.();
    c.calls.push({program,argv,context,options});
    if(argv[2]==="avm-cancel"){
      assert.equal(argv[3],c.token);
      c.cancelled?.();
      return {exitCode:0,stdout:"requested"};
    }
    c.token=argv[3];
    context.signal.addEventListener("abort",()=>reject(new Fault("CANCELLED","stopped")),{once:true});
    return result;
  };
  c.end=(state,stdout="",stderr="",token=c.token)=>{
    const footer="\nAVM_JOB "+token+" "+state+"\n";
    const out=stdout+footer,err=stderr+footer;
    const stdoutBytes=Buffer.byteLength(out),stderrBytes=Buffer.byteLength(err);
    resolve({exitCode:0,stdout:out.slice(0,65536),stderr:err.slice(0,65536),stdoutBytes,stderrBytes,
      truncated:stdoutBytes>65536||stderrBytes>65536});
  };
  return c;
}

test("SSH jobs dispatch once, pass argv without interpolation, and preserve scoped nonzero exit output",async()=>{
  const c=channel();
  const request={...job,cwd:"workspace:/work",durationMs:2345,maxBytes:4};
  let guards=0;
  const started=await linuxJobs("job.start",request,{...ctx(),beforeDispatch:()=>guards++},c.run);
  assert.deepEqual(started,{jobId:"one",state:"submitted",durationMs:3000,verified:false});
  assert.equal(guards,1);
  const {program,argv,options}=c.calls[0];
  assert.equal(program,"/bin/sh");
  assert.equal(argv[0],"-c");
  assert.equal(argv[1].includes("$(unused)"),false);
  assert.equal(argv[5].includes("$(unused)"),false);
  assert.deepEqual(argv.slice(6),[job.program,...job.argv]);
  assert.deepEqual(options,{cwd:request.cwd,maxBytes:65536});
  assert.equal((await status()).state,"submitted");
  for(const different of [{sessionId:"other"},{expectedIdentity:"b".repeat(64)},{targetOperationId:"unknown"}]){
    await assert.rejects(status({...ref,...different}),failure("JOB_RECEIPT_UNAVAILABLE"));
    await assert.rejects(linuxJobs("job.cancel",{...ref,...different},ctx(),c.run),failure("JOB_RECEIPT_UNAVAILABLE"));
  }
  await assert.rejects(linuxJobs("job.start",request,ctx(),c.run),failure("REPLAY_BLOCKED"));
  c.end("exited 19","中文","error");
  await tick();
  const finished=await status();
  assert.equal(finished.state,"failed");
  assert.equal(finished.exitCode,19);
  assert.equal(finished.stdout,"中");
  assert.equal(finished.stdoutBytes,6);
  assert.equal(finished.stderr,"erro");
  assert.equal(finished.truncated,true);
  assert.equal(finished.verified,true);
  assert.equal((await linuxJobs("job.cancel",ref,ctx(),c.run)).unchanged,true);
  assert.equal(c.calls.length,1);
});

test("SSH cancellation requires original terminal evidence and distinguishes a completion race",async()=>{
  for(const [outcome,state,cancelled] of [["cancelled -","cancelled",true],["exited 0","completed",false],["timed_out -","timed_out",false]]){
    const c=channel();
    await linuxJobs("job.start",job,ctx(),c.run);
    await assert.rejects(linuxJobs("job.cancel",ref,{...ctx(),beforeDispatch:()=>{throw new Fault("APPROVAL_REQUIRED","")}},c.run),failure("APPROVAL_REQUIRED"));
    c.cancelled=()=>c.end(outcome);
    const result=await linuxJobs("job.cancel",ref,ctx(),c.run);
    assert.equal(result.state,state);
    assert.equal(result.cancelled,cancelled);
    assert.equal(c.calls.length,2);
    assert.equal(c.calls[1].argv[2],"avm-cancel");
    await linuxJobs("disconnect",session,ctx());
  }
});

test("SSH jobs never treat broken or forged transport receipts as completion",async()=>{
  for(const finish of [
    c=>c.end("exited 0","","","bad"),
    c=>c.end("exited 999"),c=>c.end("cancelled 0"),
    c=>c.resolve({exitCode:255,stdout:"",stderr:""}),
    c=>c.end("exited 0","s".repeat(66000),"e".repeat(66000)),
    c=>c.reject(new Fault("EFFECT_UNVERIFIED","connection lost"))
  ]){
    const c=channel();
    await linuxJobs("job.start",job,ctx(),c.run);
    finish(c);
    await tick();
    const r=await status();
    assert.equal(r.state,"unknown");
    assert.equal(r.verified,false);
    assert.equal(r.retryable,false);
    await assert.rejects(linuxJobs("job.cancel",ref,ctx(),c.run),failure("JOB_STATE_UNKNOWN"));
    assert.equal(c.calls.length,1);
    closeLinuxJobs();
  }
  const c=channel();
  await linuxJobs("job.start",job,ctx(),c.run);
  c.cancelled=()=>c.reject(new Fault("CANCELLED","stopped"));
  await assert.rejects(linuxJobs("job.cancel",ref,ctx(),c.run),failure("EFFECT_UNVERIFIED"));
  assert.equal((await status()).state,"unknown");
});

test("SSH jobs preserve the other stream's receipt and cap previews independently",async()=>{
  const c=channel();
  await linuxJobs("job.start",{...job,maxBytes:13},ctx(),c.run);
  c.end("exited 0","s".repeat(66000),"ok");
  await tick();
  const r=await status();
  assert.equal(r.state,"completed");
  assert.equal(r.stdout,"s".repeat(13));
  assert.equal(r.stderr,"ok");
  assert.equal(r.stdoutBytes,66000);
  assert.equal(r.stderrBytes,2);
  assert.equal(r.truncated,true);
  closeLinuxJobs();
  const near=channel();
  await linuxJobs("job.start",job,ctx(),near.run);
  near.end("exited 0","a".repeat(65530));
  await tick();
  assert.equal((await status()).stdout,"a".repeat(65530));
});

test("SSH jobs enforce budgets, dispatch, capacity and targeted disconnect",async()=>{
  const no=async()=>assert.fail("unexpected dispatch");
  for(const invalid of [{program:"-option"},{durationMs:999},{durationMs:1800001},{maxBytes:65537}]){
    await assert.rejects(linuxJobs("job.start",{...job,...invalid},ctx(),no),failure("INVALID_ARGUMENT"));
  }
  await assert.rejects(linuxJobs("job.start",job,{deadline:0},no),failure("TIMEOUT"));
  await assert.rejects(linuxJobs("job.start",job,ctx(),async()=>({})),failure("DISPATCH_GUARD_MISSING"));
  await assert.rejects(linuxJobs("job.start",job,{...ctx(),beforeDispatch:()=>{throw new Fault("APPROVAL_REQUIRED","")}},channel().run),failure("APPROVAL_REQUIRED"));
  const starts=[];
  for(let i=0;i<8;i++){
    const c=channel();
    starts.push(c);
    await linuxJobs("job.start",{...job,sessionId:i?"other":session.sessionId,operationId:"job"+i},ctx(),c.run);
  }
  await assert.rejects(linuxJobs("job.start",job,ctx(),no),failure("JOB_LIMIT"));
  const disconnected=await linuxJobs("disconnect",{sessionId:session.sessionId},ctx());
  assert.equal(disconnected.unknownJobs,1);
  assert.equal(disconnected.localWaitersStopped,true);
  assert.equal(starts[0].calls[0].context.signal.aborted,true);
  assert.equal(starts[1].calls[0].context.signal.aborted,false);
  await assert.rejects(status({...ref,targetOperationId:"job0"}),failure("JOB_RECEIPT_UNAVAILABLE"));
  closeLinuxJobs();
  assert.equal(starts.every(c=>c.calls[0].context.signal.aborted),true);
});

// Run only in a disposable Linux test environment, with no SSH connection or external services.
test("Linux shell wrapper delivers exit, timeout and cancellation receipts",{
  skip:process.platform!=="linux"||process.env.AGENT_VMWARE_TEST_LINUX_JOBS!=="1",timeout:30000
},async()=>{
  const run=async(program,argv,context,options)=>{
    await context.beforeDispatch?.();
    const result=await execFileBounded(program,argv,context,{maxBytes:options.maxBytes});
    return {...result,exitCode:result.code};
  };
  for(const action of ["completed","failed","timed_out","cancelled"]){
    const quick=["completed","failed"].includes(action);
    const request={...job,program:quick?"/bin/sh":"/bin/sleep",durationMs:action==="timed_out"?1000:6000,
      argv:quick?["-c","printf '%s' \"$1\"; exit \"$2\"","test","a' b 中文",action==="failed"?"7":"0"]:["9"]};
    await linuxJobs("job.start",request,ctx(),run);
    if(action==="cancelled")await linuxJobs("job.cancel",ref,ctx(),run);
    const until=Date.now()+7500;
    while((await status()).state==="submitted"&&Date.now()<until)await sleep(50);
    const r=await status();
    assert.equal(r.state,action);
    if(quick)assert.equal(r.stdout,"a' b 中文");
    await linuxJobs("disconnect",session,ctx());
  }
});

