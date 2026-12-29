import test from "node:test";
import assert from "node:assert/strict";
import {resolve} from "node:path";
import {Engine} from "../dist/engine.js";
import {State} from "../dist/state.js";
import {validate,rights} from "../dist/config.js";
import {Fault} from "../dist/common.js";
import {definitions,extract} from "../dist/contracts.js";

const target={vmId:"vm",generation:1};
const expect=code=>e=>e.code===code;
const path="workspace:/file.txt";
function setup(t,options={}){
  const machine={...target,alias:"linux",uuid:"a".repeat(32),vmx:resolve("tmp/a.vmx"),grants:{test:[...rights],limited:["inspect"]},profile:"linux",guestBinding:"b".repeat(64)};
  delete machine.generation;
  const cfg=validate({schemaVersion:1,vmrun:resolve("tmp/vmrun.exe"),profiles:{linux:{kind:"ssh",workspace:"/work",alias:"host",hostRoot:resolve("tmp")}},machines:[machine]});
  const state=new State(":memory:"),log=[];
  const api={
    load:()=>cfg,paths:async()=>options.paths??[],
    read:async()=>({name:"a",uuid:options.uuid??machine.uuid}),
    host:async(c,m,op,args,ctx)=>{
      if(op==="running")return [machine.vmx];
      if(op==="status")return {powerState:options.power??"running",evidence:options.evidence??{}};
      if(op==="power.start"||op==="power.suspend"){
        await ctx.beforeDispatch?.();log.push(op);options.power=op==="power.start"?"running":"suspended";
        return {powerState:options.power,powerVerified:true};
      }
      if(op==="power.pause"||op==="power.unpause"){
        await ctx.beforeDispatch?.();options.power=op==="power.pause"?"paused":"running";
        return {powerState:options.power};
      }
      if(op==="snapshot.prepare_delete")return {name:"fixture",path:["root","fixture"],treeVersion:"tree",nodeId:"node"};
      await ctx.beforeDispatch?.();log.push(op);return {phase:"verified"};
    },
    guest:async(p,op,a,ctx)=>{
      if(op==="connect"){
        options.onConnect?.(a);
        return {binding:options.binding??machine.guestBinding,identity:"boot",capabilities:["file.read","file.stat","command"],ready:true,...options.handshake};
      }
      if(op==="disconnect")return {};
      assert.equal(a.expectedIdentity,"boot");
      await ctx.beforeDispatch?.();log.push(op);
      if(options.callback)return options.callback(op,a,ctx);
      if(op==="file.stat")return {exists:true};
      if(op==="file.read")return {text:"success"};
      return {exitCode:0,stdout:"synthetic-output"};
    }
  };
  const engines=[];
  function engine(name="test"){const e=new Engine(api,state,name);engines.push(e);return e;}
  const e=engine();
  t.after(async()=>{for(const x of engines)await x.shutdown();state.close();});
  const run=(action,extra={})=>e.invoke("run",{...target,action,requestId:"once",...extra});
  const connect=async()=>({sessionId:(await run("connect",{requestId:"connect"})).sessionId});
  return {e,cfg,state,log,run,connect,engine};
}
test("X01 status timeout blocks a session until running is reconfirmed, without inventing a power change",async t=>{
  const options={};
  const {run,e,state,connect,log}=setup(t,options);
  const status=()=>e.invoke("inspect",{vmId:"vm",kind:"status"});
  const session=await connect();
  const read=()=>e.invoke("inspect",{...target,...session,kind:"file.stat",path});
  const token=state.preview(state.target("vm"),"test","fp",{}).approvalId;
  state.grant(token);
  options.power="unknown";options.evidence={blocker:"TIMEOUT",stage:"vix",listed:true};
  for(let n=0;n<2;n++){
    const row=await status();assert.equal(row.powerState,"unknown");assert.equal(row.generation,1);
    await assert.rejects(read(),expect("POWER_UNVERIFIED"));
    await assert.rejects(run("command",{...session,program:"demo"}),expect("POWER_UNVERIFIED"));
    await assert.rejects(connect(),err=>err.code==="POWER_UNVERIFIED"&&err.details.evidence.stage==="vix");
  }
  assert.deepEqual(log,[]);
  assert.throws(()=>state.approval(token),expect("APPROVAL_INVALID"));
  options.power="running";options.evidence={};
  assert.equal((await status()).generation,1);
  assert((await read()).exists);
  options.power="unknown";options.evidence={blocker:"TIMEOUT"};
  await status();
  options.power="suspended";options.evidence={};
  assert.equal((await status()).generation,2);
  await assert.rejects(read(),expect("STALE_GENERATION"));
});
test("X01 a contradictory listing or invalid probe invalidates the guest immediately",async t=>{
  for(const evidence of [{blocker:"TIMEOUT",listed:false},{blocker:"POWER_CONFLICT"},{blocker:"POWER_PROBE_FAILED"}]){
    const options={};
    const {e,run,connect}=setup(t,options);const session=await connect();
    Object.assign(options,{power:"unknown",evidence});
    assert.equal((await e.invoke("inspect",{kind:"status",vmId:"vm"})).generation,2);
    await assert.rejects(run("command",{...session,program:"demo"}),expect("STALE_GENERATION"));
  }
});
test("W13 explicit resume uses a fresh paired session and no automatic login or power replay",async t=>{
  const connects=[];
  const options={onConnect:a=>connects.push(a),handshake:{readiness:{attempts:2,stage:"ready",lastRetry:"clock"}}};
  const {run,cfg,e,log}=setup(t,options);
  await assert.rejects(run("connect",{waitForReady:true}),expect("UNSUPPORTED"));
  Object.assign(cfg.profiles.linux,{kind:"bridge",host:"127.0.0.1",port:30443});
  const status=()=>e.invoke("inspect",{kind:"status",vmId:"vm"});
  const first=await run("connect",{generation:(await status()).generation});
  const stop=await run("power.suspend",{generation:first.generation,requestId:"pause"});
  await assert.rejects(run("connect",{generation:stop.generation,waitForReady:true}),expect("VM_NOT_RUNNING"));
  const start=await run("power.start",{generation:stop.generation,requestId:"resume",resume:true});
  const next=await run("connect",{generation:start.generation,channel:"bridge",autoStart:false,waitForReady:true});
  assert.notEqual(next.sessionId,first.sessionId);
  assert.deepEqual(connects.map(a=>a.waitForReady),[undefined,true]);
  assert.deepEqual(next.readiness,options.handshake.readiness);
  await assert.rejects(e.invoke("inspect",{kind:"file.stat",...target,path,generation:next.generation,sessionId:first.sessionId}),expect("SESSION_INVALID"));
  assert((await e.invoke("inspect",{kind:"file.stat",...target,path,generation:next.generation,sessionId:next.sessionId})).exists);
  assert.deepEqual(log,["power.suspend","power.start","file.stat"]);
});
test("W01 rejected expired guest sessions cannot satisfy cached workflow waits",async t=>{
  const options={callback:()=>{throw new Fault("SESSION_EXPIRED","expired")}};
  const {connect,e,cfg}=setup(t,options);
  cfg.profiles.linux.kind="bridge";
  const session=await connect();
  const read=s=>e.invoke("inspect",{...target,...s,kind:"file.stat",path});
  await assert.rejects(read(session),expect("SESSION_EXPIRED"));
  await assert.rejects(read(session),expect("SESSION_INVALID"));
  await assert.rejects(e.invoke("workflow",{...target,...session,action:"execute",requestId:"old-session",steps:[
    {id:"ready",op:"wait",expect:{capability:"file.read",ready:true}}
  ]}),expect("SESSION_INVALID"));
  options.callback=undefined;
  assert((await read(await connect())).exists);
});
test("V11/X01 pause invalidates the guest before the next status; unpause advances once",async t=>{
  const {run,e,log,connect}=setup(t);
  const session=await connect();
  const paused=await run("power.pause");
  assert.equal(paused.generation,2);
  await assert.rejects(run("command",{requestId:"stale",program:"test",...session}),expect("STALE_GENERATION"));
  const read=()=>e.invoke("inspect",{kind:"status",vmId:"vm"});
  assert.equal((await read()).generation,paused.generation);
  const resumed=await run("power.unpause",{requestId:"unpause",generation:paused.generation});
  assert.equal(resumed.generation,3);
  assert.equal((await read()).generation,3);
  assert.deepEqual(log,[]);
});
test("V11 direct suspend requires independent confirmation and cannot be smuggled into a workflow",async t=>{
  const {run,state,e,log}=setup(t);
  let approvalId;
  await assert.rejects(run("power.suspend",{mode:"hard"}),err=>{
    approvalId=err.details.approvalId;return err.code==="APPROVAL_REQUIRED";
  });
  const preview=state.approval(approvalId).preview;
  assert.equal(preview.mode,"hard");assert.equal(preview.action,"power.suspend");
  assert.deepEqual(log,[]);
  await assert.rejects(e.invoke("workflow",{...target,action:"plan",requestId:"p",steps:[{op:"power.suspend",mode:"hard",id:"h"}]}),expect("WORKFLOW_ACTION_BLOCKED"));
  state.grant(approvalId);
  const result=await run("power.suspend",{mode:"hard",approvalId});
  assert.equal(result.generation,2);
  assert.deepEqual(log,["power.suspend"]);
});
test("W13 verified bridge instance and interactive status reach the host without identity material",async t=>{
  const handshake={instanceId:"b".repeat(32),bootId:"private",interactive:true};
  const {run,cfg}=setup(t,{handshake});
  const p=cfg.profiles.linux;p.kind="bridge";p.host="127.0.0.1";p.port=30100;
  const r=await run("connect");
  assert.equal(r.instanceId,handshake.instanceId);assert.equal(r.interactive,true);
  assert(!("bootId" in r||"binding" in r||"identity" in r));
  const ssh=await setup(t,{handshake}).run("connect");
  assert(!("instanceId" in ssh||"interactive" in ssh));
  assert.throws(()=>extract("run",{action:"gui.launch",app:"bad/name",...target,sessionId:"s",requestId:"r"}),expect("INVALID_ARGUMENT"));
});
test("K07 legacy aliases, injected endpoints and undeclared flags are rejected, grants do not cross clients",async t=>{
  const {e,engine,run,log}=setup(t);
  await assert.rejects(e.invoke("run_command",{command:"noop"}),expect("OP_UNSUPPORTED"));
  await assert.rejects(run("connect",{host:"another"}),expect("INVALID_ARGUMENT"));
  await assert.rejects(run("connect",{autoStart:true}),expect("INVALID_ARGUMENT"));
  await assert.rejects(engine("limited").invoke("run",{action:"power.stop",...target,requestId:"a"}),expect("PERMISSION_DENIED"));
  await assert.rejects(engine("absent").invoke("inspect",{kind:"status",vmId:"vm"}),expect("PERMISSION_DENIED"));
  assert.deepEqual(log,[]);
});
test("V01/K01/W01 no implicit Kali, no duplicated VMX identity, no stale address selection",async t=>{
  const {e,run,log}=setup(t,{paths:[resolve("tmp/clone.vmx")]});
  await assert.rejects(e.invoke("run",{action:"power.reset",requestId:"x",generation:1}),expect("INVALID_ARGUMENT"));
  await assert.rejects(run("connect"),expect("VM_AMBIGUOUS"));
  await assert.rejects(run("power.start"),expect("VM_AMBIGUOUS"));
  assert.equal(log.length,0);
});
test("K01 pairing is verified and command cannot use another process session",async t=>{
  await assert.rejects(setup(t,{binding:"bad"}).connect(),expect("IDENTITY_CHANGED"));
  const {engine,connect}=setup(t);
  const session=await connect();
  await assert.rejects(engine().invoke("run",{action:"command",program:"demo",requestId:"task",...target,...session}),expect("SESSION_INVALID"));
});
test("X01 changing endpoint and recovering snapshot both invalidate guest sessions",async t=>{
  const {run,connect,cfg}=setup(t);
  const first=await connect();
  cfg.profiles.linux.alias="new";
  await assert.rejects(run("command",{...first,program:"demo"}),expect("STALE_GENERATION"));
  const second=setup(t);const active=await second.connect();
  const r=await second.run("power.reset",{mode:"soft"});assert.equal(r.generation,2);
  await assert.rejects(second.run("command",{...active,program:"demo"}),expect("STALE_GENERATION"));
});
test("W03 failed guest body cannot reach the outer success path",async t=>{
  const {run,connect}=setup(t,{callback:()=>({ok:false,exitCode:7})});
  await assert.rejects(run("command",{...await connect(),program:"demo"}),e=>e.code==="GUEST_FAILED"&&e.details.exitCode===7);
});
test("X02 timeout after dispatch persists an unknown receipt and blocks blind retry",async t=>{
  const {e,run,log,connect}=setup(t,{callback:()=>{throw new Fault("TIMEOUT","lost");}});
  const a={...await connect(),program:"demo"};
  let receipt;
  await assert.rejects(run("command",a),err=>{receipt=err.details.operationId;return err.code==="EFFECT_UNVERIFIED";});
  const r=await e.invoke("inspect",{kind:"operation",operationId:receipt,vmId:"vm"});
  assert.equal(r.phase,"unknown");
  await assert.rejects(run("command",a),expect("REPLAY_BLOCKED"));
  await assert.rejects(run("command",{...a,requestId:"again"}),expect("RECONCILE_REQUIRED"));
  assert.deepEqual(log,["command"]);
});
test("W08/V09 approval is independent, source-checked, scope-bound and one-use",async t=>{
  const {run,log,state}=setup(t);
  const args={name:"fixture",treeVersion:"tree",nodeId:"node"};
  await assert.rejects(run("snapshot.delete",{...args,nodeId:"bad"}),expect("SNAPSHOT_CHANGED"));
  let approvalId;
  await assert.rejects(run("snapshot.delete",args),e=>{approvalId=e.details.approvalId;return e.code==="APPROVAL_REQUIRED";});
  assert.deepEqual(state.approval(approvalId).preview.snapshotPath,["root","fixture"]);
  await assert.rejects(run("snapshot.delete",{...args,approvalId}),expect("APPROVAL_INVALID"));
  assert.deepEqual(log,[]);
  state.grant(approvalId);
  await run("snapshot.delete",{...args,approvalId});
  assert.throws(()=>state.grant(approvalId),expect("APPROVAL_INVALID"));
  assert.equal((await run("snapshot.delete",{...args,approvalId})).replayed,true);
  assert.deepEqual(log,["snapshot.delete"]);
});
test("V06/X02 repeated request replays compact receipt, never content or another write",async t=>{
  const {run,log,connect}=setup(t);
  const a={...await connect(),program:"demo"};
  await run("command",a);
  const r=await run("command",a);
  assert.equal(r.replayed,true);assert(!JSON.stringify(r).includes("synthetic-output"));
  await assert.rejects(run("command",{...a,argv:["changed"]}),expect("REQUEST_CONFLICT"));
  assert.equal(log.length,1);
});
test("workflow validates every step before work, disallows privilege escalation and stops on failed condition",async t=>{
  const {e,connect,log}=setup(t);const session=await connect();
  const wf=steps=>e.invoke("workflow",{action:"execute",requestId:"check",...target,...session,steps});
  const step={id:"first",op:"file.read",path};
  await assert.rejects(wf([step,{op:"command",id:"rogue",vmId:"bad",program:"x"}]),expect("INVALID_ARGUMENT"));
  await assert.rejects(wf([step,{op:"file.write",id:"replace",path,overwrite:true,text:""}]),expect("WORKFLOW_ACTION_BLOCKED"));
  assert.deepEqual(log,[]);
  await assert.rejects(wf([{...step,expect:{text:"not-matching"}},{op:"command",id:"second",program:"x"}]),expect("CONDITION_FAILED"));
  assert.deepEqual(log,["file.read"]);
});
test("workflow wait/stat/read, resume revalidates and cancellation prevents continuing",async t=>{
  const {e,connect}=setup(t);
  const req={...target,...await connect(),requestId:"workflow",steps:[
    {id:"ready",op:"wait",expect:{capability:"file.read",ready:true}},{id:"stat",op:"file.stat",path,expect:{exists:true}},{id:"read",op:"file.read",path}]};
  for(const action of ["plan","execute","resume","cancel"]){
    const r=await e.invoke("workflow",{...req,action});assert.equal(r.ok,true);
    if(action==="execute"){assert.equal(r.completed,3);assert.equal(r.results[2].result.text,"success");}
  }
  await assert.rejects(e.invoke("workflow",{...req,action:"resume"}),expect("CANCELLED"));
});
test("session disconnect does not stop VM and cannot close another session",async t=>{
  const {run,connect,log}=setup(t);
  const a=await connect(),b=await connect();
  await run("disconnect",a);
  await assert.rejects(run("command",{...a,program:"ok"}),expect("SESSION_INVALID"));
  await run("command",{...b,program:"ok"});
  assert.deepEqual(log,["command"]);
});
test("Large file extensions retain a bounded deadline, command budgets remain short",()=>{
  const base={...target,requestId:"large",sessionId:"s",action:"file.upload",hostPath:"big",path,timeoutMs:300000};
  assert.equal(extract("run",base).a.timeoutMs,300000);
  assert.throws(()=>extract("run",{...base,timeoutMs:300001}),expect("INVALID_ARGUMENT"));
  assert.throws(()=>extract("run",{...target,requestId:"x",sessionId:"s",action:"command",program:"tool",timeoutMs:90001}),expect("INVALID_ARGUMENT"));
});
test("X03 discovery is generated from strict runtime schemas",async t=>{
  const {e}=setup(t);
  for(const [op,d] of definitions){
    const r=await e.invoke("find",{kind:"operations",op});const item=r.operations[0];
    assert.equal(item.input.additionalProperties,false);
    assert.equal(item.input.properties[d.tool==="run"?"action":"kind"].const,op);
    assert.throws(()=>extract(d.tool,{op}),expect("OP_UNSUPPORTED"));
  }
});
