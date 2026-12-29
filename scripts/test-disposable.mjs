// Explicit local acceptance only. Never takes a target VM or a user's configuration.
import {join,resolve,basename,dirname} from "node:path";
import {freemem} from "node:os";
import {execFileSync} from "node:child_process";
import {readFileSync,writeFileSync,rmSync,mkdirSync,mkdtempSync,realpathSync,readdirSync} from "node:fs";
import {randomBytes} from "node:crypto";
import assert from "node:assert/strict";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {mcpResult} from "./mcp-result.mjs";
import {readVmx} from "../dist/workstation/index.js";
import {State} from "../dist/state.js";
import {baseConfig} from "../dist/config.js";
const vmrun=baseConfig().vmrun;
const vmcli=process.argv.includes("--native-probe")?join(dirname(vmrun),"vmcli.exe"):undefined;
assert.equal(process.argv[2],"--create-isolated-vm");
assert(freemem()>1.3*1024**3);
const root=resolve("tmp");mkdirSync(root,{recursive:true});
const dir=mkdtempSync(join(root,"isolated-vm-"));
assert.equal(realpathSync(dir),dir);
const vmx=join(dir,"scratch.vmx");
const uuid="564d"+randomBytes(14).toString("hex");
const bios=uuid.match(/../g).join(" ").replace(/^(.{23}) /,"$1-");
writeFileSync(vmx,[
 '.encoding = "UTF-8"','config.version = "8"','virtualHW.version = "19"',
 'guestOS = "other"','displayName = "AVM isolated '+uuid.slice(-8)+'"',
 'memsize = "192"','numvcpus = "1"','uuid.bios = "'+bios+'"',
 'uuid.action = "keep"','msg.autoAnswer = "TRUE"','ethernet0.present = "FALSE"',
 'floppy0.present = "FALSE"','usb.present = "FALSE"','sound.present = "FALSE"',
 'isolation.tools.hgfs.disable = "TRUE"','isolation.tools.copy.disable = "TRUE"',
 'isolation.tools.paste.disable = "TRUE"','tools.syncTime = "FALSE"',
 'mks.enable3d = "FALSE"','bios.bootDelay = "3000"','gui.exitOnCLIHLT = "FALSE"'
].join("\n")+"\n",{flag:"wx"});
const client=new Client({name:"local-acceptance",version:"1.0.2"});
const scope={vmId:"disposable"};
const run=(action,generation,extra={})=>invoke("run",{...scope,action,generation,requestId:action.replaceAll(".","-")+"-"+randomBytes(4).toString("hex"),timeoutMs:90000,...extra});
const status=()=>invoke("inspect",{...scope,kind:"status"});
const trace=[];
async function invoke(name,args){
  const res=await client.callTool({name:"Agent_VMware_"+name,arguments:args},undefined,{timeout:100000});
  const d=mcpResult(res);
  const row={action:args.action??args.kind,ok:d?.ok,code:d?.code,power:d?.powerState,phase:d?.phase,generation:d?.generation,reason:d?.cause??d?.evidence?.blocker};
  trace.push(row);console.log(JSON.stringify(row));
  if(!d.ok)throw Object.assign(new Error(d.code),{code:d.code,result:d});
  return d;
}
const vm=(...args)=>execFileSync(vmrun,["-T","ws",...args],{timeout:60000,windowsHide:true,encoding:"utf8"});
const listed=()=>vm("list").split(/\r?\n/).some(x=>x.trim().toLowerCase()===vmx.toLowerCase());
function readPower(){
  const r=execFileSync(vmcli,[vmx,"Power","query","-f","json"],{timeout:8000,windowsHide:true,encoding:"utf8"});
  const value=JSON.parse(r).PowerState;
  console.log("Power query",value);return value;
}
// Test approvals are confined to this generated VM, isolated state database, and a single unique leaf.
async function authorized(action,generation,args){
  const req={...args,requestId:randomBytes(16).toString("hex")};
  let ticket;
  await assert.rejects(run(action,generation,req),e=>{ticket=e.result?.approvalId;return e.code==="APPROVAL_REQUIRED";});
  const local=new State(join(dir,"state.db"));
  try{
    const a=local.approval(ticket);
    assert.equal(a.vmId,"disposable");assert.equal(a.preview.action,action);
    assert.equal(realpathSync(dir),dir);assert.equal((await readVmx(vmx)).uuid,uuid);
    if(action==="snapshot.delete"){
      assert.equal(a.preview.name,"BeforeRecovery");assert.equal(a.preview.treeVersion,args.treeVersion);
      assert.equal(a.preview.nodeId,args.nodeId);assert.equal(a.preview.snapshotPath.at(-1),"BeforeRecovery");
      assert(!listed());
    }else{
      assert(["power.suspend","power.stop","power.reset"].includes(action));
      assert.equal(a.preview.mode,"hard");
    }
    local.grant(ticket);
  }finally{local.close();}
  return run(action,generation,{...req,approvalId:ticket});
}
try{
  assert.equal(vm("list").trim(),"Total running VMs: 0");
  if(vmcli)readPower();
  writeFileSync(join(dir,"machines.json"),JSON.stringify({schemaVersion:1,vmrun,vmcli,profiles:{},machines:[{...scope,alias:"scratch",uuid,vmx,grants:{smoke:["inspect","power","snapshot"]}}]}));
  await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve("dist/cli.js"),"serve","--home",dir,"--client","smoke"],stderr:"inherit"}));
  assert.equal((await client.listTools()).tools.length,4);
  let st=await status();assert.equal(st.powerState,vmcli?"powered_off":"not_listed");
  await invoke("inspect",{kind:"hardware",...scope});
  const first=await run("power.start",st.generation,{acknowledgeNotListed:true});
  assert.equal(first.powerState,"running");assert.equal(listed(),true);
  st=await status();
  if(vmcli&&process.argv.includes("--pause-test")){
    const pause=await run("power.pause",st.generation).catch(err=>{readPower();throw err});
    assert.equal(pause.powerState,"paused");readPower();
    const back=await run("power.unpause",pause.generation);
    st=await status();assert.equal(back.generation,st.generation);assert.equal(st.powerState,"running");
    console.log("PASS: actual pause and unpause");
  }
  if(process.argv.includes("--snapshots")){
    assert.equal((await readVmx(vmx)).uuid,uuid);
    // Workstation itself initializes the empty chain. This is never enabled for an existing VM.
    vm("snapshot",vmx,"ScratchBaseline");
    const tree=await invoke("inspect",{kind:"snapshot.tree",...scope});
    console.log("baseline",tree.nodes.length,tree.blockers);
    assert.equal(tree.nodes.length,1);
    const proof={purpose:"recovery_checkpoint",necessity:"Verify this ephemeral VM can recover after the second transition",changeTarget:"Only the disposable memory state and scratch snapshot tree",recoveryTarget:"Return to the sole scratch baseline without touching user VMs"};
    await run("snapshot.create",st.generation,{...proof,name:"BeforeRecovery"});
    const second=await invoke("inspect",{kind:"snapshot.tree",...scope});
    assert.equal(second.nodes.length,2);
    const original=second.nodes.find(n=>n.name==="ScratchBaseline");
    const req={...proof,name:original.name,nodeId:original.id,treeVersion:second.treeVersion,requestId:"restore-disposable",purpose:"rollback_recovery"};
    let ticket;
    await assert.rejects(run("snapshot.revert",st.generation,req),err=>{ticket=err.result?.approvalId;return err.code==="APPROVAL_REQUIRED";});
    const authority=new State(join(dir,"state.db"));
    try{
      const approval=authority.approval(ticket);
      assert.equal(approval.vmId,"disposable");assert.equal(approval.preview.name,"ScratchBaseline");
      assert.equal((await readVmx(vmx)).uuid,uuid);
      authority.grant(ticket);
    }finally{authority.close();}
    try{await run("snapshot.revert",st.generation,{...req,approvalId:ticket});}
    catch(err){
      const data=await invoke("inspect",{kind:"snapshot.tree",...scope});
      const pick=t=>({power:t.powerState,current:t.currentId,chain:t.chainConsistent,blockers:t.blockers,ids:t.nodes.map(n=>[n.id,n.parentId,n.identity.slice(0,7)])});
      console.log("Diagnostic",JSON.stringify({before:pick(second),after:pick(data),checkpoint:readFileSync(vmx,"utf8").match(/^checkpoint\.vmState.*$/gm)}));
      throw err;
    }
    const final=await invoke("inspect",{kind:"snapshot.tree",...scope});
    assert.equal(final.currentId,original.id);
    console.log("PASS: actual Workstation checkpoint, approval and rollback");
    st=await status();
  }else await invoke("inspect",{kind:"snapshot.tree",...scope});
  if(st.powerState==="not_listed"||st.powerState==="suspended"){
    await run("power.start",st.generation,st.powerState==="suspended"?{resume:true}:{acknowledgeNotListed:true});st=await status();
  }
  const paused=vmcli?await authorized("power.suspend",st.generation,{mode:"hard"}):await run("power.suspend",st.generation);
  assert.equal(paused.powerState,"suspended");
  st=await status();
  const resumed=await run("power.start",st.generation,{resume:true});
  assert.equal(resumed.powerState,"running");
  if(vmcli&&process.argv.includes("--snapshots")){
    const stopped=await authorized("power.stop",resumed.generation,{mode:"hard"});
    assert.equal(stopped.powerState,"powered_off");readPower();
    const token=await run("snapshot.prepare_delete",stopped.generation,{name:"BeforeRecovery"});
    const {name,nodeId,treeVersion}=token;
    await authorized("snapshot.delete",stopped.generation,{name,nodeId,treeVersion});
    const tree=await invoke("inspect",{kind:"snapshot.tree",...scope});
    assert.deepEqual(tree.nodes.map(n=>n.name),["ScratchBaseline"]);
    assert.equal(tree.currentId,tree.nodes[0].id);
    console.log("PASS: delete one non-current leaf; original baseline retained");
    await run("power.start",stopped.generation);
  }
  if(vmcli&&process.argv.includes("--reset-test")){
    st=await status();
    const log=join(dir,"vmware.log"),before=readFileSync(log,"utf8");
    await assert.rejects(authorized("power.reset",st.generation,{mode:"hard",acknowledgeUnverified:true}),e=>e.code==="EFFECT_UNVERIFIED"&&e.result.cause==="BOOT_PROBE_REQUIRED");
    await new Promise(r=>setTimeout(r,2000));
    const extra=readFileSync(log,"utf8").slice(before.length);
    console.log("Scratch reset evidence",extra.split(/\r?\n/).filter(s=>/reset/i.test(s)).slice(-10).map(s=>s.slice(-115)));
    assert.match(extra,/reset/i);
    assert((await status()).frozen);
    console.log("PASS: scratch reset sent, no reboot guarantee without a guest boot marker");
  }
  await client.close();
  assert.equal(listed(),true,"MCP close must leave VM powered on");
  console.log("PASS: start, suspend, resume and shutdown ownership");
} finally{
  await client.close().catch(()=>{});
  assert.equal(realpathSync(dir),dir);
  const machine=await readVmx(vmx);
  assert.equal(machine.uuid,uuid);
  if(listed())vm("stop",vmx,"hard");
  assert(!listed());
  if(!readdirSync(dir).some(x=>x.endsWith(".lck"))&&basename(dir).startsWith("isolated-vm-")&&dir.startsWith(root+"\\"))
    rmSync(dir,{recursive:true,force:true,maxRetries:4});
  console.log("Verified scratch VM not running");
}
