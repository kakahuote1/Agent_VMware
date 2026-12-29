import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {join,resolve} from "node:path";
import {execFileSync} from "node:child_process";
import {LocalConfig,validate,baseConfig,machineDigest} from "../dist/config.js";
import {VERSION} from "../dist/protocol.js";
const version=JSON.parse(readFileSync(new URL("../package.json",import.meta.url))).version;
function fixture(t) {
  mkdirSync("tmp",{recursive:true});
  const tmp=mkdtempSync(resolve("tmp","入口 path-"));
  const file=join(tmp,"测试机.vmx");
  writeFileSync(file,'.encoding = "UTF-8"\ndisplayName = "测试机"\nuuid.bios = "56 4d 31 32 33 34 35 36-37 38 39 31 32 33 34 35"\n');
  const local=new LocalConfig(tmp);
  const cfg=baseConfig();cfg.vmrun=join(tmp,"missing","vmrun.exe");
  writeFileSync(local.file,JSON.stringify(cfg));
  const command=(...args)=>JSON.parse(execFileSync(process.execPath,[resolve("dist/cli.js"),...args,"--home",tmp],{encoding:"utf8",timeout:12000,windowsHide:true}));
  const vmId=command("enroll","--vmx",file,"--alias","测试","--id","unit").vmId;
  t.after(()=>rmSync(tmp,{recursive:true,force:true,maxRetries:5}));
  return {file,tmp,local,vmId,command};
}
test("X03 real CLI accepts spaces, direct local enrollment grants inspect only, unknown credentials rejected",t=>{
  const {local,vmId,command}=fixture(t);
  assert.equal(vmId,"unit");
  const c=local.load();assert.deepEqual(c.machines[0].grants.local,["inspect"]);
  assert.equal(command("doctor").vmrun,false);
  assert.throws(()=>validate({...c,password:"dummy"}),{code:"CONFIG_INVALID"});
  assert.throws(()=>validate({...c,machines:[...c.machines,{...c.machines[0],vmId:"clone",alias:"dup"}]}),{code:"VM_AMBIGUOUS"});
  assert.equal(version,VERSION);
});
test("V03 X03 CLI enables and removes local power evidence without replacing registrations",t=>{
  const {tmp,local,command}=fixture(t);
  const vmrun=join(tmp,"vmrun.exe"), vmcli=join(tmp,"vmcli.exe");
  // Non-executable placeholders. Registration must never run the provider.
  writeFileSync(vmrun,"");writeFileSync(vmcli,"");
  const machines=local.load().machines;
  assert.equal(command("init","--vmrun",vmrun,"--vmcli",vmcli).vmcli,true);
  const active=local.load();
  assert.equal(active.vmcli,vmcli);
  assert.deepEqual(active.machines,machines);
  assert.throws(()=>validate({...active,vmcli:vmrun}),{code:"CONFIG_INVALID"});
  assert.equal(command("init","--vmcli","off").vmcli,false);
  const disabled=local.load();
  assert.equal(disabled.vmcli,undefined);
  assert.deepEqual(disabled.machines,machines);
  assert.notEqual(machineDigest(active,machines[0]),machineDigest(disabled,machines[0]));
});
test("X03 real MCP initialize/list/call/errors/transport-close, four tools only, no automatic login",async t=>{
  const {tmp,vmId}=fixture(t);
  const client=new Client({name:"acceptance",version:"1"});
  const transport=new StdioClientTransport({command:process.execPath,args:[resolve("dist/cli.js"),"serve","--home",tmp],env:{...process.env,APPDATA:tmp,NODE_NO_WARNINGS:"1"},stderr:"pipe"});
  await client.connect(transport,{timeout:12000});
  try{
    const call=(tool,args)=>client.callTool({name:"Agent_VMware_"+tool,arguments:args},undefined,{timeout:12000});
    assert.equal(client.getServerVersion().version,VERSION);
    assert.deepEqual((await client.listTools()).tools.map(t=>t.name),["find","inspect","run","workflow"].map(op=>"Agent_VMware_"+op));
    const response=await call("find",{kind:"machines",query:"测试"});
    assert.deepEqual(JSON.parse(response.content[0].text),response.structuredContent);
    assert.equal(response.structuredContent.total,1);
    assert.equal(response.structuredContent.machines[0].listed,null);
    assert.equal((await call("inspect",{kind:"status",vmId})).structuredContent.powerState,"unknown");
    const unauthorized=await call("run",{action:"power.start",requestId:"attempt",generation:1,vmId});
    assert.equal(unauthorized.isError,true);
    assert.deepEqual(JSON.parse(unauthorized.content[0].text),unauthorized.structuredContent);
    assert.equal(unauthorized.structuredContent.code,"PERMISSION_DENIED");
    const invalid=await call("inspect",{kind:"hardware"});
    assert.equal(invalid.isError,true);
    assert.equal(invalid.structuredContent.code,"INVALID_ARGUMENT");
    const info=await call("find",{kind:"operations",op:"file.write"});
    assert.deepEqual(info.structuredContent.operations[0].input.additionalProperties,false);
    assert(!JSON.stringify(info).includes(tmp));
    const f=await call("workflow",{action:"plan",vmId,generation:1,requestId:"trial",steps:[{op:"hardware",id:"step1"}]});
    assert.equal(f.structuredContent.validated,true);
  }finally{await client.close();}
});
