// Read-only against host inventory. Uses disposable local config. Never log VM names, paths or identifiers.
import {mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {join,resolve} from "node:path";
import {performance} from "node:perf_hooks";
import {baseConfig} from "../dist/config.js";
import {readVmx,inventory} from "../dist/workstation/index.js";
import {Engine} from "../dist/engine.js";
import {State} from "../dist/state.js";
import assert from "node:assert/strict";
assert.equal(process.argv[2],"--local-read-only");
mkdirSync("tmp",{recursive:true});
const dir=mkdtempSync(resolve("tmp","bench-")),cfg=baseConfig();
for(const file of await inventory()){
  const hw=await readVmx(file);
  const vmId="local-"+(cfg.machines.length+1);
  cfg.machines.push({vmId,alias:vmId,vmx:file,uuid:hw.uuid,grants:{bench:["inspect"]},protected:[]});
}
const state=new State(join(dir,"state.db"));
const engine=new Engine({load:()=>cfg},state,"bench");
const stats=[];
async function measure(name,n,action){
  const values=[];
  for(let i=0;i<n;i++){
    const t=performance.now();await action(i);values.push(performance.now()-t);
  }
  values.sort((a,b)=>a-b);
  const p=score=>Math.round(values[Math.ceil(score*n)-1]*1000)/1000;
  stats.push({name,n,p50:p(.5),p95:p(.95),max:p(1)});
}
try{
  const warm=()=>engine.invoke("find",{kind:"machines"});
  for(let i=0;i<5;i++)await warm();
  await measure("cached inventory ms",100,warm);
  await measure("action schemas ms",100,()=>engine.invoke("find",{kind:"operations",op:"file.read"}));
  const states={};const snapshots=[];
  await measure("status refresh ms",20,async i=>{
    const m=cfg.machines[i%cfg.machines.length];
    const r=await engine.invoke("inspect",{kind:"status",vmId:m.vmId});
    states[m.vmId]=r.powerState;
  });
  for(const m of cfg.machines) {
    const t=await engine.invoke("inspect",{kind:"snapshot.health",vmId:m.vmId});
    snapshots.push({count:t.nodes.length,readable:t.chainConsistent,blockers:t.blockers});
  }
  console.log(JSON.stringify({stats,states,snapshots},null,2));
}finally{
  await engine.shutdown();state.close();
  rmSync(dir,{recursive:true,force:true,maxRetries:4});
}
