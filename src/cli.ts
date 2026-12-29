#!/usr/bin/env node
import {parseArgs} from "node:util";
import {realpath,readFile,stat} from "node:fs/promises";
import path from "node:path";
import {createInterface} from "node:readline/promises";
import {randomUUID} from "node:crypto";
import {LocalConfig,rights,validate,type Machine,type Right} from "./config.js";
import {Fault,ensure,failure,digest} from "./common.js";
import {Engine,connectionResult} from "./engine.js";
import {State} from "./state.js";
import {inventory,readVmx,Workstation} from "./workstation/index.js";
import {guestCall,closeSSH} from "./guest/index.js";
import {serve,VERSION} from "./protocol.js";

const parsed=parseArgs({allowPositionals:true,options:{
  home:{type:"string"},client:{type:"string"},vm:{type:"string"},vmx:{type:"string"},vmrun:{type:"string"},vmcli:{type:"string"},
  alias:{type:"string"},profile:{type:"string"},file:{type:"string"},rights:{type:"string"},id:{type:"string"},
  "check-guest":{type:"boolean"},note:{type:"string"},protect:{type:"string"},root:{type:"string"},clients:{type:"string"}
}});
const v=parsed.values,command=parsed.positionals[0]??"serve";
const print=(value:any)=>process.stdout.write(JSON.stringify(value,null,2)+"\n");
function required(s:string|undefined,key:string){
  ensure(s,"INVALID_ARGUMENT","缺少选项 --"+key);return s;
}
async function confirm(label:string,token:string) {
  ensure(process.stdin.isTTY&&process.stdout.isTTY,"LOCAL_CONFIRMATION_REQUIRED","请从独立交互式本机终端确认");
  const reader=createInterface({input:process.stdin,output:process.stdout});
  try {
    const got=await reader.question(label+"，确认请输入 "+token+" > ",{signal:AbortSignal.timeout(120000)});
    ensure(got===token,"DENIED","已取消");
  }finally{reader.close();}
}
async function main(){
  ensure(parsed.positionals.length<=1,"INVALID_ARGUMENT","请使用命名选项");
  if(command==="help"){
    print({version:VERSION,usage:"agent-vmware <command> [--home absolute-path] [--client local]",commands:[
      "serve","init [--vmrun absolute-exe] [--vmcli absolute-exe|off]","inventory","profile --id name --file path.json",
      "enroll --vmx file.vmx --alias name [--id vm-id] [--profile name] [--protect comma-list]",
      "grant --vm vm-id --client client --rights inspect,connect,read","pair --vm vm-id",
      "doctor [--vm vm-id] [--check-guest]","approve --id approvalId","review --vm vm-id --id operationId --note evidence",
      "fleet-init --root existing-directory --clients client[,client]","provision --id new-vm --client client [--root existing-directory]",
      "remove --vm vm-id","export-schema"]});return;
  }
  if(command==="export-schema"){
    const {z}=await import("zod");const {schema}=await import("./config.js");print(z.toJSONSchema(schema,{target:"draft-7"}));return;
  }
  const local=new LocalConfig(v.home);
  const original=local.load(),c=structuredClone(original);
  const db=new State(path.join(local.root,"state.db"));
  const client=v.client??"local";
  const engine=new Engine({load:()=>local.load(),replace:(prev,next)=>local.replace(prev,next)},db,client);
  let done=false,started=false;
  const cleanup=async()=>{
    if(done)return;done=true;
    await engine.shutdown();closeSSH();db.close();
  };
  const find=()=>{
    const key=required(v.vm,"vm");
    const matches=c.machines.filter(x=>x.vmId===key||x.alias===key);
    ensure(matches.length===1,"VM_AMBIGUOUS","需明确指定唯一的已登记机器");return matches[0];
  };
  const save=()=>{
    local.replace(original,validate(c));
    for(const m of original.machines){
      const updated=c.machines.find(x=>x.vmId===m.vmId);
      if(!updated||digest(updated)!==digest(m)||c.vmrun!==original.vmrun||c.vmcli!==original.vmcli||m.profile&&digest(c.profiles[m.profile])!==digest(original.profiles[m.profile])){
        const old=db.target(m.vmId);
        if(old)db.invalidate(old);
      }
    }
  };
  try{
    switch(command){
      case "serve":await serve(engine,cleanup);started=true;return;
      case "fleet-init":
      case "provision":{
        const install=command==="provision";
        if(!install||v.root){
          const root=required(v.root,"root");
          const {paths,checked}=await import("./workstation/fleet-files.js");
          paths(root,"probe");await checked(root,"dir");
          const clients=install?[client]:required(v.clients,"clients").split(",");
          if(install&&c.fleet)ensure(c.fleet.root===root&&c.fleet.clients.includes(client),"CONFLICT","请用 fleet-init 单独调整管理目录或权限");
          else {
            c.fleet={root,clients};
            if(!c.vmcli){
              const probe=path.join(path.dirname(c.vmrun),"vmcli.exe");
              if(await stat(probe).then(s=>s.isFile(),()=>false))c.vmcli=probe;
            }
            validate(c);
            print({root,clients,vmcli:c.vmcli,newMachines:"inspect,power,snapshot,manage",installedGuest:"connect,read,write,command,jobs"});
            await confirm("确认专用目录及新机长期授权",clients.join(","));
            save();
          }
        }
        if(!install){print({configured:true});return;}
        const vmId="_fleet",newId=required(v.id,"id");
        const {generation}=await engine.invoke("inspect",{kind:"fleet",vmId});
        const args={vmId,generation,action:"vm.install",template:"alpine-virt-3.23.4",newId,requestId:randomUUID(),timeoutMs:600000};
        try{print(await engine.invoke("run",args));}
        catch(e){
          if(!(e instanceof Fault&&e.code==="APPROVAL_REQUIRED"))throw e;
          const approvalId=e.details.approvalId;
          print(db.approval(approvalId));
          await confirm("确认下载固定镜像、创建新机并启动，自动配对普通 SSH 用户",newId);
          db.grant(approvalId);print(await engine.invoke("run",{...args,approvalId}));
        }
        return;
      }
      case "init":{
        if(v.vmrun)c.vmrun=await realpath(v.vmrun);
        ensure(path.basename(c.vmrun).toLowerCase()==="vmrun.exe"&&(await stat(c.vmrun)).isFile(),"VMRUN_MISSING","找不到 vmrun.exe");
        if(v.vmcli==="off")delete c.vmcli;
        else if(v.vmcli){
          const provider=await realpath(v.vmcli);
          ensure(path.basename(provider).toLowerCase()==="vmcli.exe"&&(await stat(provider)).isFile(),"VMCLI_MISSING","请选择已安装的 vmcli.exe");
          c.vmcli=provider;
        }
        save();print({config:local.file,version:VERSION,vmcli:!!c.vmcli});return;
      }
      case "inventory":{
        const files=await inventory();
        const list=[];
        for(const file of files){
          try{const h=await readVmx(file);list.push({file,name:h.name,identity:h.uuid.slice(-8),suspend:h.suspend});}
          catch(e){list.push({file,error:failure(e).code});}
        }
        print(list);return;
      }
      case "profile":{
        const name=required(v.id,"id");const p=required(v.file,"file");
        ensure((await stat(p)).size<65536,"INVALID_ARGUMENT","配置文件过大");
        const raw=JSON.parse((await readFile(p,"utf8")).replace(/^\uFEFF/,""));
        ensure(!["__proto__","constructor","prototype"].includes(name),"INVALID_ARGUMENT","无效名称");
        c.profiles[name]=raw;
        for(const m of c.machines)if(m.profile===name)delete m.guestBinding;
        save();print({profile:name,paired:false});return;
      }
      case "enroll":{
        const vmx=await realpath(required(v.vmx,"vmx")),vmId=v.id??randomUUID();
        const hw=await readVmx(vmx);
        ensure(hw.uuid,"VM_INVALID","VMX 缺少唯一身份，暂不登记");
        const m:Machine={vmId,vmx,alias:required(v.alias,"alias"),uuid:hw.uuid,profile:v.profile,protected:v.protect?.split(",")??[],grants:{[client]:["inspect"]}};
        c.machines.push(m);save();print({vmId,alias:m.alias,client,rights:["inspect"]});return;
      }
      case "grant":{
        const m=find(),list=required(v.rights,"rights").split(",") as Right[];
        ensure(list.every(r=>rights.includes(r)),"INVALID_ARGUMENT","未知权限",{supported:rights});
        if(list.some(x=>x!=="inspect")){
          print({target:m.alias,vmId:m.vmId,client,permissions:list});
          await confirm("将按目标独立授权。command 允许以来宾账户执行程序",m.vmId);
        }
        m.grants[client]=list;save();print({vmId:m.vmId,client,rights:list});return;
      }
      case "remove":{
        const m=find();await confirm("仅移除本机登记 "+m.alias,m.vmId);
        c.machines=c.machines.filter(x=>x.vmId!==m.vmId);save();print({removed:m.vmId});return;
      }
      case "approve":{
        const req=db.approval(required(v.id,"id"));print(req);
        await confirm("请核对目标、参数和影响范围，确认一次性操作",req.id);
        db.grant(req.id);print({granted:true,expires:req.expires});return;
      }
      case "review":{
        const m=v.vm==="_fleet"?{alias:"Fleet",vmId:"_fleet"}:find(),op=required(v.id,"id");
        print({vmId:m.vmId,alias:m.alias,unknown:db.target(m.vmId)?.frozen});
        await confirm("确认已独立核实操作结果、无未完成变更并解除冻结",op);
        db.recovery(m.vmId,op,required(v.note,"note"));print({reviewed:op});return;
      }
      case "doctor":
      case "pair":{
        const m=v.vm||command==="pair"?find():undefined;
        if(command==="doctor"){
          print(await engine.invoke("inspect",{kind:"doctor",vmId:m?.vmId}));
          if(m)print(await engine.invoke("inspect",{kind:"status",vmId:m.vmId}));
          if(!v["check-guest"])return;
        }
        ensure(m&&m.profile,"GUEST_CHANNEL_REQUIRED","先指定配置过来宾通道的目标");
        const profile=c.profiles[m.profile];
        const ctx={deadline:Date.now()+15000};
        const h=await readVmx(m.vmx);
        ensure(h.uuid===m.uuid,"IDENTITY_CHANGED","机器身份变化");
        const power=await new Workstation(c.vmrun,undefined,{vmcli:c.vmcli}).call(m.vmx,"status",{},ctx);
        ensure(power.powerState==="running","VM_NOT_RUNNING","只验证已运行的虚拟机");
        const sessionId=randomUUID();
        try{
          const data=await guestCall(profile,"connect",{sessionId},ctx);
          if(profile.kind==="bridge-v2"){print({diagnostic:true,ready:false,reachable:data.reachable,upgradeRequired:true});return;}
          ensure(data.binding,"PAIRING_REQUIRED","来宾没有返回身份");
          if(command==="pair"){
            print({alias:m.alias,profile:m.profile,binding:data.binding});
            await confirm("请从独立可信来源核对来宾机器与主机密钥",m.vmId);
            m.guestBinding=data.binding;save();
          }
          ensure(m.guestBinding===data.binding,"IDENTITY_CHANGED","来宾尚未配对或身份变化");
          print(connectionResult(profile,data));
        }finally{await guestCall(profile,"disconnect",{sessionId},{deadline:Date.now()+1000}).catch(()=>{});}
        return;
      }
      default:throw new Fault("INVALID_ARGUMENT","未知命令，请使用 help");
    }
  }finally{if(!started)await cleanup();}
}
main().catch(e=>{const error=failure(e);process.stderr.write(JSON.stringify({code:error.code,message:error.message,details:error.details})+"\n");process.exitCode=1;});
