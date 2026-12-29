import {z} from "zod";
import {Fault,ensure} from "./common.js";
import {id,label,type Right} from "./config.js";

export type Input=Record<string,any>;
type Fields=Record<string,z.ZodType>;
export type Def={permission:Right; route:"guest"|"host"|"local"; tool:"run"|"inspect"; schema:z.ZodObject<any>; change:boolean; session:boolean};
const reg=new Map<string,Def>();
const target={vmId:id},version={...target,generation:z.number().int().positive()};
const timeoutMs=z.number().int().min(100).max(90000).optional();
const details=z.string().trim().min(16).max(1024);
const proof={purpose:z.enum(["before_risky_change","before_untrusted_execution","before_toolchain_change","recovery_checkpoint","rollback_recovery"]),necessity:details,changeTarget:details,recoveryTarget:details};
const node={name:label,nodeId:label,treeVersion:label};
const file={path:z.string().max(4096).startsWith("workspace:/")};
const replace={overwrite:z.boolean().optional(),expectedSha256:z.string().regex(/^[a-f0-9]{64}$/i).optional()};
const transfer={...file,...replace,hostPath:z.string().min(1).max(4096),transferId:id.optional(),timeoutMs:z.number().int().min(100).max(300000).optional()};
const mode=z.enum(["soft","hard"]).optional();
function define(op:string,tool:Def["tool"],route:Def["route"],permission:Right,fields:Fields={},change=tool==="run",session=route==="guest"){
  reg.set(op,{tool,permission,route,change,session,schema:z.strictObject({
    ...(tool==="run"?{action:z.literal(op)}:{kind:z.literal(op)}),
    ...(tool==="run"||session?version:target),
    ...(session?{sessionId:id}:{}),
    ...(tool==="run"?{requestId:id}:{}),
    ...(change?{approvalId:id.optional()}:{}),
    timeoutMs,...fields
  })});
}
define("status","inspect","host","inspect",{refresh:z.boolean().optional()});
for(const op of ["hardware","tools","snapshot.tree","snapshot.health"]) define(op,"inspect","host","inspect");
define("connection","inspect","host","inspect",{wait:z.boolean().optional()});
define("variable","inspect","host","inspect",{name:label});
define("operation","inspect","local","inspect",{operationId:id});
define("transfer","inspect","local","inspect",{transferId:id});
define("connect","run","guest","connect",{channel:z.enum(["ssh","bridge","bridge-v2"]).optional(),autoStart:z.literal(false).optional(),
  waitForReady:z.boolean().optional().describe("Wait within timeoutMs for the paired v3 bridge after resume. Never starts the VM.")},false,false);
define("disconnect","run","guest","connect",{},false);
define("power.start","run","host","power",{resume:z.boolean().optional(),acknowledgeNotListed:z.boolean().optional(),waitForIp:z.boolean().optional()});
define("power.stop","run","host","power",{mode});
define("power.reset","run","host","power",{mode,acknowledgeUnverified:z.boolean().optional()});
for(const op of ["power.pause","power.unpause"])define(op,"run","host","power");
define("power.suspend","run","host","power",{mode});
define("snapshot.create","run","host","snapshot",{name:label,...proof});
define("snapshot.revert","run","host","snapshot",{...node,...proof});
define("snapshot.prepare_delete","run","host","snapshot",{name:label},false);
define("snapshot.delete","run","host","snapshot",node);
const commandFields={program:z.string().min(1).max(4096),argv:z.array(z.string().max(16384)).max(128).optional(),cwd:file.path.optional(),encoding:z.enum(["utf-8","gbk","oem"]).optional(),maxBytes:z.number().int().min(1).max(65536).optional()};
define("command","run","guest","command",commandFields);
define("job.start","run","guest","jobs",{...commandFields,durationMs:z.number().int().min(1000).max(1800000).optional()});
define("job.status","inspect","guest","jobs",{targetOperationId:id});
define("files","inspect","guest","read",{path:file.path.optional(),offset:z.number().int().nonnegative().optional(),limit:z.number().int().positive().max(256).optional()});
define("file.stat","inspect","guest","read",file);
define("file.read","inspect","guest","read",{...file,offset:z.number().int().nonnegative().optional(),maxBytes:z.number().int().positive().max(262144).optional(),encoding:z.enum(["utf8","base64"]).optional()});
define("file.write","run","guest","write",{...file,...replace,text:z.string().max(262144).optional(),base64:z.string().max(349528).optional()});
define("file.upload","run","guest","write",transfer);
define("file.download","run","guest","write",transfer);
define("gui","inspect","guest","read",{launchId:id.optional()});
define("guest.operation","inspect","guest","read",{targetOperationId:id});
define("gui.launch","run","guest","gui",{app:z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)});
define("gui.close","run","guest","gui",{launchId:id});
define("bridge.maintenance","run","guest","maintenance",{seconds:z.number().int().min(1).max(3600)});
define("job.cancel","run","guest","command",{targetOperationId:id});
const point=z.number().int().min(0).max(32767).optional();
for(const op of ["desktop.observe","desktop.capture"])define(op,"run","guest","desktop",{launchId:id});
define("desktop.act","run","guest","desktop",{
  launchId:id,revision:z.string().regex(/^[a-f0-9]{64}$/),actionType:z.enum(["click","text","key","drag","scroll"]),
  nodeId:id.optional(),text:z.string().max(4096).optional(),x:point,y:point,toX:point,toY:point,
  key:z.enum(["Enter","Tab","Escape","Backspace","Delete","Left","Right","Up","Down","Home","End","PageUp","PageDown","Space"]).optional(),
  delta:z.number().int().min(-1200).max(1200).refine(n=>n!==0).optional()
});
const cpus=z.number().int().min(1).max(32),memoryMB=z.number().int().min(256).max(131072).multipleOf(4),diskGB=z.number().int().min(1).max(2048);
const network=z.enum(["disabled","hostonly","nat","lan"]),iso=z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,155}\.iso$/i);
const long=z.number().int().min(1000).max(600000).optional(),slot=z.number().int().min(0).max(1);
const template=z.literal("alpine-virt-3.23.4");
define("fleet","inspect","local","manage");
define("iso.fetch","run","host","manage",{template,timeoutMs:long});
define("vm.install","run","host","manage",{template,newId:id,timeoutMs:long});
define("vm.create","run","host","manage",{newId:id,guestOS:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),cpus,memoryMB,diskGB,firmware:z.enum(["bios","efi"]).optional(),network:network.optional(),segment:id.optional(),iso:iso.optional(),seedIso:iso.optional(),serial:z.boolean().optional(),timeoutMs:long});
define("vm.clone","run","host","manage",{newId:id,timeoutMs:long});
define("vm.configure","run","host","manage",{cpus:cpus.optional(),memoryMB:memoryMB.optional()});
define("vm.expand","run","host","manage",{diskGB,timeoutMs:long});
define("vm.network","run","host","manage",{network,index:z.number().int().min(0).max(9).optional(),segment:id.optional()});
define("iso.mount","run","host","manage",{iso,slot:slot.optional()});
define("iso.eject","run","host","manage",{slot:z.union([slot,z.literal("all")]).optional()});
export const definitions=reg;
export function risky(op:string,a:Input){
  return /^(vm|iso|desktop)\./.test(op)||["snapshot.delete","snapshot.revert","gui.launch","gui.close","bridge.maintenance","job.start","job.cancel"].includes(op)||a.mode==="hard"||a.overwrite===true||a.expectedSha256!==undefined;
}
export function parse<T extends z.ZodType>(schema:T,raw:unknown):z.infer<T>{
  const result=schema.safeParse(raw);
  if(!result.success)throw new Fault("INVALID_ARGUMENT","参数不符合当前动作定义",{fields:result.error.issues.slice(0,10).map(i=>i.path.join("."))});
  return result.data;
}
export const findSchema=z.strictObject({kind:z.enum(["machines","operations","profiles","capabilities"]),vmId:id.optional(),query:label.optional(),op:label.optional(),includeOffline:z.boolean().optional(),running:z.boolean().optional(),refresh:z.boolean().optional(),offset:z.number().int().nonnegative().max(100000).optional(),limit:z.number().int().min(1).max(100).optional(),timeoutMs});
export const inspectDoctor=z.strictObject({kind:z.literal("doctor"),vmId:id.optional(),timeoutMs});
export const flowSchema=z.strictObject({action:z.enum(["plan","execute","resume","cancel"]),...version,sessionId:id.optional(),requestId:id,steps:z.array(z.record(z.string(),z.unknown())).min(1).max(32).optional(),timeoutMs});
export function extract(tool:"run"|"inspect",raw:Input) {
  const op=raw[tool==="run"?"action":"kind"] as string;
  const def=reg.get(op);
  ensure(def&&def.tool===tool,"OP_UNSUPPORTED","请先通过 find.operations 查询可用操作");
  const a=parse(def.schema,raw) as Input;
  if(op==="vm.configure")ensure(a.cpus!==undefined||a.memoryMB!==undefined,"INVALID_ARGUMENT","须指定 CPU 或内存");
  if(op==="vm.network"||op==="vm.create")ensure((a.network==="lan")===(a.segment!==undefined),"INVALID_ARGUMENT","仅 LAN 区段需要 segment");
  if(a.newId)ensure(a.newId.toLowerCase()!=="_fleet","INVALID_ARGUMENT","保留标识");
  if(op==="desktop.act"){
    const keys=["nodeId","text","key","x","y","toX","toY","delta"].filter(k=>a[k]!==undefined).sort().join(",");
    const forms:Record<string,string[]>={click:["nodeId","x,y"],text:["text","nodeId,text"],key:["key"],drag:["toX,toY,x,y"],scroll:["delta,x,y"]};
    ensure(forms[a.actionType].includes(keys),"INVALID_ARGUMENT","桌面动作参数组合错误");
  }
  if(op==="file.write")ensure((a.text===undefined)!==(a.base64===undefined),"INVALID_ARGUMENT","必须且只能指定 text 或 base64 其中一项");
  return {op,def,a};
}
export const toolNames=["find","inspect","run","workflow"] as const;
export function listTools(){
  return toolNames.map(name=>{
    const key=name==="run"?"action":"kind";
    const synopsis={
      find:"Discover registered machines and capabilities. Use kind=operations with op to retrieve strict schemas.",
      inspect:"Read doctor or machine status, snapshots, guest files and operation receipts. Select vmId explicitly.",
      run:"One bounded action. Supply vmId, generation and requestId. Guest operations require an owned session. Never retry unknown writes.",
      workflow:"Plan or execute a validated single-VM sequence. Resume only after checking receipts. Explicitly cancel with the same requestId."
    };
    const schema=name==="find"?findSchema:name==="workflow"?flowSchema:undefined;
    const inputSchema=schema?z.toJSONSchema(schema,{target:"draft-7"}):{type:"object",properties:{[key]:{type:"string",enum:[...(name==="inspect"?["doctor"]:[]),...[...reg].filter(x=>x[1].tool===name).map(x=>x[0])]},vmId:{type:"string"},generation:{type:"integer"},sessionId:{type:"string"},requestId:{type:"string"},timeoutMs:{type:"integer"}},required:[key],additionalProperties:true};
    return {name:"Agent_VMware_"+name,description:synopsis[name],inputSchema:{...inputSchema,type:"object" as const},annotations:{readOnlyHint:name==="find"||name==="inspect",destructiveHint:name==="run"||name==="workflow",openWorldHint:true}};
  });
}
export function describe(op:string,d:Def,full:boolean){
  return {op,tool:d.tool,permission:d.permission,channel:d.route,session:d.session,changesState:d.change,approval:risky(op,{})?"local":"conditional",
    ...(full?{input:z.toJSONSchema(d.schema,{target:"draft-7"}),output:{ok:"boolean",code:"error code on failure",operationId:"UUID for dispatched writes"},deadlineMs:["vm.create","vm.clone","vm.install","vm.expand","iso.fetch"].includes(op)?600000:["file.upload","file.download"].includes(op)?300000:90000,errors:["INVALID_ARGUMENT","STALE_GENERATION","PERMISSION_DENIED","EFFECT_UNVERIFIED"]}:{})};
}
