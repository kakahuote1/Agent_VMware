import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {resolve,join} from "node:path";
import {State} from "../dist/state.js";
import {execFileBounded} from "../dist/common.js";

const fault=code=>e=>e.code===code;
function setup(t){
  let now=1000;
  const state=new State(":memory:",()=>now);
  t.after(()=>state.close());
  return {state,vm:state.observe("one","id"),advance:amount=>{now+=amount;}};
}
test("X01/V06 two independent stdio processes contend on the same VM, others proceed",async t=>{
  mkdirSync("tmp",{recursive:true});
  const dir=mkdtempSync(resolve("tmp","two processes-"));
  const file=join(dir,"test.db");
  const db=new State(file);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true,maxRetries:3});});
  db.observe("A","id");
  const mod=new URL("../dist/state.js",import.meta.url).href;
  const runner=(vm)=>new Promise((res,rej)=>{
    let text="";
    const script="import {State} from "+JSON.stringify(mod)+";const db=new State("+JSON.stringify(file)+");try{const m=db.observe('"+vm+"','id');db.begin(m,'"+Math.random()+"','req','command','fp');console.log('started')}catch(e){console.log(e.code)}finally{db.close()}";
    const c=spawn(process.execPath,["--input-type=module","-e",script],{windowsHide:true,timeout:8000});
    c.on("error",rej);c.stdout.on("data",b=>text+=b);
    c.on("close",code=>code?rej(new Error("Child "+code)):res(text.trim()));
  });
  const [a,b,c]=await Promise.all([runner("A"),runner("A"),runner("B")]);
  assert.deepEqual([a,b].sort(),["BUSY","started"]);assert.equal(c,"started");
});
test("V07 lease lost after dispatch freezes only this VM until local reconciliation",t=>{
  const {state:s,vm,advance}=setup(t);
  const {operationId:id}=s.begin(vm,"app","req","command","fp");
  s.dispatch(vm,id,"fp",undefined,"app",false);
  advance(31000);s.observe(vm.id,"id");
  assert.equal(s.receipt(vm.id,"app",id).phase,"unknown");
  assert.throws(()=>s.begin(vm,"app","req2","command","fp"),fault("RECONCILE_REQUIRED"));
  s.begin(s.observe("two","id2"),"app","req","command","fp");
  assert.throws(()=>s.recovery(vm.id,"wrong","sufficient evidence"),fault("CONFLICT"));
  s.recovery(vm.id,id,"manually reviewed after crash");
  assert.equal(s.target(vm.id).generation,2);
});
test("V09 approval is expiring, locally granted and bound to target, tree, request and generation",t=>{
  const {vm,state:s,advance}=setup(t);
  const {operationId:id}=s.begin(vm,"app","delete","delete","fp");
  const {approvalId:a}=s.preview(vm,"app","fp",{});
  const approve=(key,token=a)=>s.dispatch(vm,id,key,token,"app",false);
  assert.throws(()=>approve("fp"),fault("APPROVAL_INVALID"));
  s.grant(a);
  assert.throws(()=>approve("different-tree"),fault("APPROVAL_INVALID"));
  approve("fp");
  assert.throws(()=>s.grant(a),fault("APPROVAL_INVALID"));
  const fresh=s.preview(vm,"app","b",{});advance(600001);
  assert.throws(()=>s.grant(fresh.approvalId),fault("APPROVAL_INVALID"));
});
test("X01 changing guest, registration, session owner, VM or power expires old session",t=>{
  const {vm,state:s,advance}=setup(t);
  s.openSession(vm,"task","session","boot1");
  assert.throws(()=>s.session(vm,"other","session"),fault("SESSION_INVALID"));
  assert.equal(s.openSession(vm,"task","new","boot2"),2);
  assert.throws(()=>s.session(vm,"task","session"),fault("STALE_GENERATION"));
  const v2=s.target(vm.id);s.observePower(v2,"running");s.observePower(v2,"suspended");
  assert.throws(()=>s.session(v2,"task","new"),fault("STALE_GENERATION"));
  const v3=s.observe(vm.id,"changed");s.openSession(v3,"task","ttl","boot3");
  advance(900001);assert.throws(()=>s.session(v3,"task","ttl"),fault("SESSION_INVALID"));
});
test("X02 repeated request collision, replay, no dispatch after preflight lease expiry",t=>{
  const {vm,state:s,advance}=setup(t);
  const begin=(fp="fp")=>s.begin(vm,"app","req","command",fp);
  const first=begin();assert.equal(begin().replayed,true);
  assert.throws(()=>begin("different"),fault("REQUEST_CONFLICT"));
  advance(30001);s.observe(vm.id,"id");
  assert.throws(()=>s.dispatch(vm,first.operationId,"fp",undefined,"app",false),fault("LEASE_LOST"));
  assert.equal(s.receipt(vm.id,"app",first.operationId).effect,"none");
});
test("K03/X02 bounded stream drain preserves UTF-8 and independent stderr",async()=>{
  const r=await execFileBounded(process.execPath,["-e","process.stdout.write('abc中'.repeat(100000));process.stderr.write('ok')"],{deadline:Date.now()+8000},{maxBytes:4});
  assert.equal(r.stdout,"abc");assert.equal(r.truncated,true);assert.equal(r.stdoutBytes,600000);assert.equal(r.stderr,"ok");
});
test("K05/X02 child timeout, cancellation and expired budget make no false success",async()=>{
  const run=ctx=>execFileBounded(process.execPath,["-e","setTimeout(()=>{},10000)"],ctx);
  await assert.rejects(run({deadline:Date.now()+150}),fault("TIMEOUT"));
  await assert.rejects(run({deadline:Date.now()+500,signal:AbortSignal.abort()}),fault("CANCELLED"));
  await assert.rejects(run({deadline:0}),fault("TIMEOUT"));
});
