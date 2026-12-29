import test from "node:test";
import assert from "node:assert/strict";
import {resolve} from "node:path";
import {Engine} from "../dist/engine.js";
import {State} from "../dist/state.js";
import {validate,rights} from "../dist/config.js";
import {Fault} from "../dist/common.js";
import {extract} from "../dist/contracts.js";

const target={vmId:"guest",generation:1};
const launchId="1".repeat(32),revision="2".repeat(64),identity="3".repeat(64);
const fail=code=>e=>e.code===code;
const secret="private-input-中文";
const textAction={launchId,revision,actionType:"text",nodeId:"editor",text:secret};

// Exercise the real host dispatcher, policy, operation receipts and workflow database.
// Inject only the VM inventory and guest I/O, with no external files or network.
function fixture(t,options={}){
  const db=new State(":memory:"),calls=[],handshakes=[];
  const machine={vmId:"guest",alias:"vm",uuid:"4".repeat(32),guestBinding:"5".repeat(64),
    vmx:resolve("tmp/guest.vmx"),profile:"ssh",grants:{tester:rights.filter(r=>!options.omit?.includes(r))}};
  const cfg=validate({schemaVersion:1,vmrun:resolve("tmp/vmrun.exe"),machines:[machine],
    profiles:{ssh:{kind:"ssh",alias:"fixture",workspace:"/work",hostRoot:resolve("tmp")}}});
  const engine=new Engine({
    load:()=>cfg,paths:async()=>[],read:async()=>({uuid:machine.uuid,name:machine.alias}),
    host:async(_cfg,_machine,op)=>{
      if(op==="running")return [machine.vmx];
      if(op==="status")return {powerState:"running"};
      assert.fail("unexpected VM command "+op);
    },
    guest:async(_profile,op,a,ctx)=>{
      if(op==="disconnect")return {disconnected:true};
      if(op==="connect"){
        handshakes.push(a);
        const capabilities=["file.stat"];
        if(a.enableJobs)capabilities.push("job.start","job.status","job.cancel");
        if(a.enableDesktop)capabilities.push("desktop.observe","desktop.act","desktop.capture","gui.launch","gui.close");
        return {identity,binding:machine.guestBinding,ready:true,capabilities,
          ...(a.enableDesktop?{desktop:{backend:"xvfb",available:true,apps:["editor"]}}:{})};
      }
      assert.equal(a.expectedIdentity,identity);
      if(["job.start","job.cancel","gui.launch","gui.close","desktop.act"].includes(op))await ctx.beforeDispatch();
      calls.push({op,a});
      if(options.respond)return options.respond(op,a);
      switch(op){
        case "job.start":return {jobId:a.operationId,state:"submitted",verified:false};
        case "job.status":return {jobId:a.targetOperationId,state:"failed",exitCode:9,stderr:secret,verified:true};
        case "job.cancel":return {jobId:a.targetOperationId,state:"cancelled",cancelled:true,verified:true};
        case "gui.launch":return {launchId,owned:true};
        case "gui.close":return {launchId,closed:true};
        case "desktop.observe":return {launchId,revision,nodes:[{nodeId:"editor",text:secret}]};
        case "desktop.capture":return {launchId,revision,base64:Buffer.from(secret).toString("base64"),bytes:23,sha256:"a".repeat(64)};
        case "desktop.act":return {launchId,revision:"f".repeat(64),previousRevision:a.revision,verified:true};
        default:assert.fail("unexpected guest command "+op);
      }
    }
  },db,"tester");
  t.after(async()=>{await engine.shutdown();db.close();});
  const run=(action,fields={})=>engine.invoke("run",{...target,action,requestId:action.replace(".","-"),...fields});
  const connect=async()=>({sessionId:(await run("connect")).sessionId});
  const approve=async(action,fields)=>{
    let approvalId;
    await assert.rejects(run(action,fields),e=>{
      approvalId=e.details?.approvalId;
      return e.code==="APPROVAL_REQUIRED"&&!!approvalId;
    });
    const preview=db.approval(approvalId).preview;
    db.grant(approvalId);
    return {approved:{...fields,approvalId},preview};
  };
  const receipt=operationId=>engine.invoke("inspect",{vmId:target.vmId,kind:"operation",operationId});
  return {engine,db,calls,handshakes,connect,run,approve,receipt};
}

test("SSH capability discovery, handshakes and execution agree on paired grants",async t=>{
  for(const [missing,op,fields] of [
    ["command","job.start",{program:"demo"}],["jobs","job.start",{program:"demo"}],
    ["desktop","gui.launch",{app:"editor"}],["gui","desktop.observe",{launchId}],
    ["desktop","desktop.capture",{launchId}],["gui","desktop.act",textAction]
  ]){
    const {engine,run,connect,calls,handshakes}=fixture(t,{omit:[missing]});
    const session=await connect();
    const found=await engine.invoke("find",{kind:"capabilities",vmId:"guest",op});
    assert.equal(found.operations[0].allowed,false);
    assert.equal(found.operations[0].reason,"PERMISSION_DENIED");
    assert.equal(handshakes[0][op.startsWith("job.")?"enableJobs":"enableDesktop"],undefined);
    await assert.rejects(run(op,{...fields,...session}),fail("PERMISSION_DENIED"));
    assert.deepEqual(calls,[]);
  }
  const {run,handshakes}=fixture(t);
  const connected=await run("connect");
  assert.equal(handshakes[0].enableJobs,true);
  assert.equal(handshakes[0].enableDesktop,true);
  assert.deepEqual(connected.desktop.apps,["editor"]);
  assert.ok(connected.capabilities.includes("job.status"));
  assert.equal(connected.identity,undefined);
  assert.equal(connected.binding,undefined);
});

test("Background command approval hides argv, binds changes, and replay keeps only the job ID",async t=>{
  const {engine,connect,run,approve,receipt,calls}=fixture(t);
  const session=await connect();
  const fields={...session,program:"demo",argv:[secret],durationMs:4000};
  const {approved,preview}=await approve("job.start",fields);
  assert.equal(preview.program,"demo");
  assert.equal(preview.durationMs,4000);
  assert.equal(preview.argumentCount,1);
  assert.equal(JSON.stringify(preview).includes(secret),false);
  await assert.rejects(run("job.start",{...approved,argv:["changed"]}),fail("APPROVAL_INVALID"));
  await assert.rejects(run("job.start",{...approved,durationMs:5000}),fail("APPROVAL_INVALID"));
  assert.equal(calls.length,0);
  const r=await run("job.start",approved);
  assert.equal(r.jobId,r.operationId);
  assert.equal(r.state,"submitted");
  assert.equal(r.verified,false);
  const replay=await run("job.start",approved);
  assert.equal(replay.replayed,true);
  assert.equal(replay.summary.jobId,r.jobId);
  assert.equal(JSON.stringify(await receipt(r.operationId)).includes(secret),false);
  const ref={...session,targetOperationId:r.jobId};
  const status=await engine.invoke("inspect",{...target,...ref,kind:"job.status"});
  assert.equal(status.exitCode,9);
  assert.equal(status.stderr,secret);
  const cancel=await approve("job.cancel",ref);
  assert.equal(cancel.preview.targetOperationId,r.jobId);
  await assert.rejects(run("job.cancel",{...cancel.approved,targetOperationId:"other"}),fail("APPROVAL_INVALID"));
  assert.equal((await run("job.cancel",cancel.approved)).cancelled,true);
  assert.deepEqual(calls.map(c=>c.op),["job.start","job.status","job.cancel"]);
});

test("Owned desktop reads require approval and operation receipts omit both pixels and node text",async t=>{
  const {run,approve,receipt,connect,calls}=fixture(t);
  const session=await connect();
  const launch=await approve("gui.launch",{...session,app:"editor"});
  assert.equal((await run("gui.launch",launch.approved)).launchId,launchId);
  for(const op of ["desktop.observe","desktop.capture"]){
    const {approved,preview}=await approve(op,{...session,launchId});
    assert.equal(preview.launchId,launchId);
    await assert.rejects(run(op,{...approved,launchId:"other"}),fail("APPROVAL_INVALID"));
    const result=await run(op,approved);
    assert.equal(result.revision,revision);
    if(op==="desktop.observe")assert.equal(result.nodes[0].text,secret);
    else assert.equal(Buffer.from(result.base64,"base64").toString(),secret);
    for(const saved of [await receipt(result.operationId),await run(op,approved)]){
      assert.equal(saved.phase,"verified");
      assert.equal(saved.summary.launchId,launchId);
      assert.equal(JSON.stringify(saved).includes(secret),false);
      assert.equal(JSON.stringify(saved).includes(Buffer.from(secret).toString("base64")),false);
    }
  }
  const close=await approve("gui.close",{...session,launchId});
  assert.equal((await run("gui.close",close.approved)).closed,true);
  assert.deepEqual(calls.map(c=>c.op),["gui.launch","desktop.observe","desktop.capture","gui.close"]);
});

test("Desktop approval ties text to a specific revision and rejects malformed action combinations",async t=>{
  const {connect,approve,run,calls}=fixture(t);
  const session=await connect();
  for(const action of [
    {actionType:"click",x:0},{actionType:"click",x:1,y:2,nodeId:"editor"},
    {actionType:"key",key:"Alt+Tab"},{actionType:"text",text:secret,y:1},
    {actionType:"drag",x:1,y:1,toX:3},{actionType:"scroll",x:1,y:1,delta:0}
  ]){
    assert.throws(()=>extract("run",{...target,...session,action:"desktop.act",requestId:"bad",launchId,revision,...action}),fail("INVALID_ARGUMENT"));
  }
  const {approved,preview}=await approve("desktop.act",{...session,...textAction});
  assert.equal(preview.revision,revision);
  assert.equal(preview.textLength,secret.length);
  assert.equal(preview.nodeId,"editor");
  assert.equal(JSON.stringify(preview).includes(secret),false);
  for(const changed of [{revision:"b".repeat(64)},{text:"different"},{nodeId:"other"}]){
    await assert.rejects(run("desktop.act",{...approved,...changed}),fail("APPROVAL_INVALID"));
  }
  assert.equal((await run("desktop.act",approved)).verified,true);
  assert.equal(calls.length,1);
});

test("Workflow preflight blocks every separately approved guest action before touching earlier steps",async t=>{
  const {connect,engine,calls}=fixture(t);
  const session=await connect();
  const stat={id:"check",op:"job.status",targetOperationId:"job"};
  const flow=(action,steps)=>engine.invoke("workflow",{...target,...session,requestId:"workflow",action,steps});
  for(const op of ["job.start","job.cancel","gui.launch","gui.close","desktop.act","desktop.observe","desktop.capture"]){
    for(const action of ["plan","execute"])await assert.rejects(flow(action,[stat,{id:"blocked",op}]),fail("WORKFLOW_ACTION_BLOCKED"));
  }
  assert.equal(calls.length,0);
  const ready={id:"checkReady",op:"wait",expect:{capability:"job.status",ready:true}};
  assert.equal((await flow("execute",[ready,{...stat,expect:{exitCode:9}}])).completed,2);
  assert.deepEqual(calls.map(c=>c.op),["job.status"]);
});

test("Repeated End at a line boundary is not replayed and permits observation and closing the owned window",async t=>{
  const options={respond:()=>({launchId,actionType:"key",revision:"a".repeat(64),previousRevision:revision,verified:false,changed:false})};
  const f=fixture(t,options),session=await f.connect();
  const args=await f.approve("desktop.act",{...session,launchId,revision,actionType:"key",key:"End"});
  const result=await f.run("desktop.act",args.approved);
  assert.equal(result.phase,"unobserved");assert.equal(result.verified,false);assert.equal(result.retryable,false);
  assert.equal((await f.receipt(result.operationId)).effect,"unobserved");
  await assert.rejects(f.run("desktop.act",args.approved),fail("REPLAY_BLOCKED"));
  assert.equal(f.calls.length,1);
  options.respond=undefined;
  for(const op of ["desktop.observe","gui.close"]){
    const r=await f.approve(op,{...session,launchId});assert.equal((await f.run(op,r.approved)).phase,"verified");
  }
});

test("Unconfirmed input freezes subsequent mutations and lost read-only captures remain retryable with fresh approval",async t=>{
  const input=fixture(t,{respond:()=>({verified:false,changed:false})});
  const request=await input.approve("desktop.act",{...await input.connect(),...textAction});
  let operationId;
  await assert.rejects(input.run("desktop.act",request.approved),e=>{
    operationId=e.details.operationId;
    return e.code==="EFFECT_UNVERIFIED"&&e.details.effect==="unknown";
  });
  assert.equal((await input.receipt(operationId)).phase,"unknown");
  await assert.rejects(input.run("desktop.act",request.approved),fail("REPLAY_BLOCKED"));
  assert.equal(input.calls.length,1);
  const options={respond:()=>{throw new Fault("TIMEOUT","lost frame")}};
  const read=fixture(t,options);
  const args={...await read.connect(),launchId};
  const capture=await read.approve("desktop.capture",args);
  await assert.rejects(read.run("desktop.capture",capture.approved),e=>{
    operationId=e.details.operationId;
    return e.code==="TIMEOUT"&&e.details.phase==="failed";
  });
  assert.equal((await read.receipt(operationId)).phase,"failed");
  options.respond=undefined;
  const fresh=await read.approve("desktop.capture",{...args,requestId:"another"});
  assert.equal((await read.run("desktop.capture",fresh.approved)).phase,"verified");
});

