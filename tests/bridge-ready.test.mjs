import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {syncBuiltinESMExports} from "node:module";
import {fileURLToPath} from "node:url";
import tls from "node:tls";
import timers from "node:timers/promises";
import {guestCall} from "../dist/guest/index.js";
import {frame} from "../dist/guest/bridge.js";
import {CHUNK,sha} from "../dist/guest/shared.js";

// Exercise the actual frame, pin, correlation and deadline checks without a listener,
// real credentials, a running VM or wall-clock sleeps.
const raw=Buffer.from("fixture"),certFile=fileURLToPath(import.meta.url);
const profile={kind:"bridge",host:"127.0.0.1",port:12345,serverSha256:sha(raw),certFile,keyFile:certFile};
const sessionId="one-session";
const hello={version:3,ready:true,sessionId,instanceId:"instance",bootId:"boot",
  capabilities:["command"],maxChunkBytes:CHUNK,maxRequestBytes:1024*1024};

function fixture(t){
  let now=Date.now(),next,delays,requests,calls,closed;
  t.mock.method(Date,"now",()=>now);
  t.mock.method(timers,"setTimeout",async (ms,_,{signal})=>{
    delays.push(ms);
    now+=ms;
    next.abort?.abort();
    signal?.throwIfAborted();
  });
  t.mock.method(tls,"connect",()=>{
    const step=next.steps[Math.min(calls++,next.steps.length-1)];
    const socket=new EventEmitter();
    socket.destroy=()=>{closed++};
    socket.getPeerCertificate=()=>({raw,valid_from:new Date(now-60000).toUTCString(),
      valid_to:new Date(now+(step.expired?-1000:60000)).toUTCString()});
    function error(code){socket.emit("error",Object.assign(new Error("private diagnostic"),{code}))}
    socket.write=body=>{
      const req=JSON.parse(body.subarray(4));
      requests.push(req);
      if(step.drop)return socket.emit("close");
      if(step.reset)return error("ECONNRESET");
      const result=step.code?{}:{...hello,...step.hello};
      socket.emit("data",frame({v:3,id:req.id,ok:!step.code,code:step.code,result,...step.reply}));
    };
    queueMicrotask(()=>{
      if(step.tcp)return error(step.tcp);
      socket.emit("connect");
      if(step.cancel)next.abort.abort();
      if(step.tls)return error(step.tls);
      socket.emit("secureConnect");
    });
    return socket;
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()});
  return (steps,{op="connect",args={},budget=30000,override={},abort}={})=>{
    next={steps,abort};
    delays=[];requests=[];calls=closed=0;
    const deadline=now+budget;
    const result=guestCall({...profile,...override},op,{sessionId,waitForReady:true,...args},
      {deadline,signal:abort?.signal});
    return {result,requests,delays,deadline,checkCount(n){assert.equal(calls,n);assert.equal(closed,n)}};
  };
}

test("Bridge readiness waits for TCP, then correlated clock refusals on one pinned session",async t=>{
  const run=fixture(t);
  const trial=run([{tcp:"EHOSTUNREACH"},{tcp:"ECONNREFUSED"},{code:"DEADLINE_INVALID"},{code:"REQUEST_EXPIRED"},{}]);
  const info=await trial.result;
  assert.deepEqual(info.readiness,{attempts:5,stage:"ready",lastRetry:"clock"});
  assert.equal(info.binding,profile.serverSha256);
  trial.checkCount(5);
  assert.deepEqual(trial.delays,[250,500,1000,2000]);
  assert.equal(trial.requests.length,3);
  for(const req of trial.requests){
    assert.equal(req.sessionId,sessionId);
    assert.equal(req.id,trial.requests[0].id);
    assert.equal(req.expiresAt,trial.deadline);
    assert.equal(req.op,"connect");
    assert.deepEqual(req.args,{});
  }
});

test("Bridge readiness caps retries and backoff, observes the original deadline and cancellation",async t=>{
  const run=fixture(t);
  const capped=run([{tcp:"ETIMEDOUT"}],{budget:120000});
  await assert.rejects(capped.result,e=>e.code==="BRIDGE_UNAVAILABLE"&&e.details.readiness.attempts===24);
  capped.checkCount(24);
  assert.equal(capped.delays.length,23);
  assert.equal(Math.max(...capped.delays),5000);
  const timed=run([{code:"DEADLINE_INVALID"}],{budget:400});
  await assert.rejects(timed.result,e=>e.code==="TIMEOUT"&&e.details.readiness.stage==="clock");
  timed.checkCount(2);
  assert.deepEqual(timed.delays,[250,150]);
  const cancelled=run([{tcp:"ENETUNREACH"},{}],{abort:new AbortController()});
  await assert.rejects(cancelled.result,e=>e.code==="CANCELLED"&&e.details.readiness.stage==="network");
  cancelled.checkCount(1);
  const stopped=run([{cancel:true}],{abort:new AbortController()});
  await assert.rejects(stopped.result,e=>e.code==="CANCELLED"&&e.details.readiness.stage==="tls");
  stopped.checkCount(1);
  assert.equal(stopped.requests.length,0);
});

test("Bridge readiness never retries credentials, identity, TLS, malformed replies or guest policy",async t=>{
  const run=fixture(t);
  const invalid=run([{}],{override:{certFile:"relative"}});
  await assert.rejects(invalid.result,{code:"BRIDGE_CREDENTIALS"});
  invalid.checkCount(0);
  const wrongPin=run([{code:"DEADLINE_INVALID"}],{override:{serverSha256:"0".repeat(64)}});
  await assert.rejects(wrongPin.result,{code:"IDENTITY_CHANGED"});
  wrongPin.checkCount(1);
  assert.equal(wrongPin.requests.length,0);
  for(const [step,code] of [
    [{expired:true},"IDENTITY_CHANGED"],
    [{tcp:"EACCES"},"BRIDGE_UNAVAILABLE"],
    [{tls:"ETIMEDOUT"},"BRIDGE_UNAVAILABLE"],
    [{tls:"ERR_SSL_TLSV1_ALERT_UNKNOWN_CA"},"BRIDGE_UNAVAILABLE"],
    [{code:"DEADLINE_INVALID",reply:{id:"other"}},"PROTOCOL_MISMATCH"],
    [{code:"REQUEST_EXPIRED",reply:{v:2}},"PROTOCOL_MISMATCH"],
    [{hello:{sessionId:"other"}},"PROTOCOL_MISMATCH"],
    [{hello:{ready:false,maintenance:true}},"BRIDGE_NOT_READY"],
    [{code:"MAINTENANCE"},"MAINTENANCE"],
    [{code:"SESSION_CONFLICT"},"SESSION_CONFLICT"],
    [{code:"BRIDGE_UNAVAILABLE"},"BRIDGE_UNAVAILABLE"],
    [{drop:true},"BRIDGE_DISCONNECTED"],
    [{reset:true},"BRIDGE_UNAVAILABLE"]
  ]){
    const trial=run([step,{}]);
    await assert.rejects(trial.result,e=>e.code===code&&e.details.readiness.attempts===1&&
      !JSON.stringify(e.details).includes("private diagnostic"));
    trial.checkCount(1);
    assert.deepEqual(trial.delays,[]);
  }
});

test("Bridge waiting requires explicit true on connect and cannot replay a dispatched mutation",async t=>{
  const run=fixture(t);
  const spoofed=run([{hello:{readiness:{stage:"private diagnostic"}}}],{args:{waitForReady:false}});
  assert.equal(Object.hasOwn(await spoofed.result,"readiness"),false);
  for(const args of [{waitForReady:undefined},{waitForReady:false},{waitForReady:"true"}]){
    const trial=run([{tcp:"ECONNREFUSED"},{}],{args});
    await assert.rejects(trial.result,e=>e.code==="BRIDGE_UNAVAILABLE"&&!e.details.readiness);
    trial.checkCount(1);
  }
  for(const [step,code] of [[{drop:true},"EFFECT_UNVERIFIED"],[{code:"REQUEST_EXPIRED"},"REQUEST_EXPIRED"]]){
    const trial=run([step,{}],{op:"command",args:{expectedIdentity:profile.serverSha256+".boot",program:"example"}});
    await assert.rejects(trial.result,{code});
    trial.checkCount(1);
    assert.equal(trial.requests.length,1);
    assert.equal(trial.requests[0].op,"command");
  }
});
