import {randomUUID} from "node:crypto";
import {realpath,access} from "node:fs/promises";

import {Fault,digest,ensure,failure,remaining,type Context} from "./common.js";
import {normalize,machineDigest,id,type Config,type Machine,type Right} from "./config.js";
import {definitions,describe,parse,extract,risky,flowSchema,findSchema,inspectDoctor,type Def,type Input} from "./contracts.js";
import {State,type Target} from "./state.js";
import {inventory,readVmx,Workstation} from "./workstation/index.js";
import {guestCall,type Profile} from "./guest/index.js";
import {manage,fleetTarget,templates} from "./workstation/manage.js";


type Host=(cfg:Config,m:Machine|undefined,op:string,a:Input,ctx:Context)=>Promise<any>;
export interface Dependencies {
  load:()=>Config;
  replace?:(expected:Config,updated:Config)=>void;
  fleetRunner?:typeof import("./common.js").execFileBounded;
  paths?:()=>Promise<string[]>;
  read?: (path:string)=>Promise<{uuid:string;name:string}>;
  host?:Host;
  guest?: (profile:Profile,op:string,a:Input,ctx:Context)=>Promise<any>;
}
const defaultHost:Host=(cfg,m,op,a,ctx)=>new Workstation(cfg.vmrun,undefined,{protectedNames:m?.protected,vmcli:cfg.vmcli}).call(m?.vmx??"",op,a,ctx);

const changedPower=new Set(["power.start","power.stop","power.suspend","power.reset","power.pause","power.unpause","snapshot.revert"]);

// Keep the handshake fields needed by verify.ps1, never expose the transport's private identity.
export function connectionResult(profile:Profile,info:Input) {
  return {ready:true,capabilities:info.capabilities,...(profile.kind==="ssh"&&info.desktop?{desktop:info.desktop}:{}),...(profile.kind==="bridge"?
    {instanceId:info.instanceId,interactive:info.interactive===true,...(info.readiness?{readiness:info.readiness}:{})}: {})};
}
const privateErrors=new Set(["TIMEOUT","CANCELLED","PROCESS_ERROR","CHILD_EXIT_UNVERIFIED","LEASE_LOST","OUTPUT_ERROR","STDIN_FAILED","INTERNAL","EFFECT_UNVERIFIED","BRIDGE_TIMEOUT","CONNECTION_LOST"]);
const asObj=(value:any):Input=>value && typeof value==="object"&&!Array.isArray(value)?value:{value};
export class Engine {
  readonly instance=randomUUID();
  private read:NonNullable<Dependencies["read"]>;
  private paths:NonNullable<Dependencies["paths"]>;
  private host:Host;
  private guest:NonNullable<Dependencies["guest"]>;
  private cache?:Index;
  private connections=new Map<string,{profile:Profile;vmId:string;expires:number;capabilities:string[]}>();
  private jobs=new Map<string,AbortController>();
  private reap:NodeJS.Timeout;
  constructor(private services:Dependencies,readonly db:State,readonly client:string){
    parse(id,client);
    this.read=services.read??readVmx;
    this.paths=services.paths??inventory;
    this.host=services.host??defaultHost;
    this.guest=services.guest??guestCall;
    this.reap=setInterval(()=>{for(const [sid,x] of this.connections) if(x.expires<Date.now())void this.release(sid);},30000);
    this.reap.unref();
  }
  private async release(sessionId:string){
    const c=this.connections.get(sessionId);
    if(!c)return;
    this.connections.delete(sessionId);
    this.db.disconnect(this.instance,sessionId);
    await this.guest(c.profile,"disconnect",{sessionId},{deadline:Date.now()+1500}).catch(()=>{});
  }
  async shutdown(){
    clearInterval(this.reap);
    for(const c of this.jobs.values())c.abort();
    await Promise.all([...this.connections.keys()].map(s=>this.release(s)));
    this.db.disconnect(this.instance);
  }
  private can(m:Machine,permission:Right){
    const rights=m.grants[this.client]??[];
    return rights.includes("inspect")&&rights.includes(permission);
  }
  private registered(c:Config,key:string,permission:Right="inspect"){
    const m=key==="_fleet"?fleetTarget(c):c.machines.find(item=>item.vmId===key);
    ensure(m,"VM_MISSING","必须明确选择一台已登记的虚拟机");
    ensure(this.can(m,permission),"PERMISSION_DENIED","调用方没有此目标的操作权限",{permission});
    return m;
  }
  private async index(c:Config,ctx:Context,fresh=false){
    const revision=digest(c);
    if(!fresh && this.cache && this.cache.revision===revision && Date.now()-this.cache.at<2000)return this.cache;
    const files=new Map(c.machines.map(m=>[normalize(m.vmx),m.vmx]));
    const warnings:string[]=[];
    try{for(const p of await this.paths())files.set(normalize(p),p);}catch{warnings.push("INVENTORY_UNAVAILABLE");}
    let running:Set<string>|undefined;
    try{
      const paths:string[]=await this.host(c,undefined,"running",{},ctx);
      running=new Set(paths.map(p=>normalize(p)));
      for(const p of paths)files.set(normalize(p),p);
    }catch{warnings.push("RUNNING_LIST_UNAVAILABLE");}
    const items:Item[]=[];
    for(const [k,p] of files){
      remaining(ctx);
      const m=c.machines.find(x=>normalize(x.vmx)===k);
      let name=m?.alias??"unavailable",uuid:string|undefined,error:string|undefined;
      try{const hw=await this.read(p);uuid=hw.uuid;name=m?.alias??hw.name;
        if(m && m.uuid!==uuid)error="IDENTITY_CHANGED";
      }catch(e){error=failure(e).code;}
      items.push({path:p,uuid,m,name,error,listed:running?.has(k)??null});
    }
    for(const it of items)if(it.uuid && items.some(x=>x!==it&&it.uuid===x.uuid)) it.error="VM_AMBIGUOUS";
    return this.cache={at:Date.now(),items,revision,warnings} as Index;
  }
  private async resolve(c:Config,m:Machine,ctx:Context,strict:boolean){
    remaining(ctx);
    const t=this.db.observe(m.vmId,machineDigest(c,m));
    if(strict){
      const all=await this.index(c,ctx,true);
      const it=all.items.find(x=>x.m?.vmId===m.vmId);
      ensure(it&&!it.error,it?.error??"VM_MISSING","无法唯一确认虚拟机身份");
    }
    const hardware=await this.read(m.vmx);
    ensure(hardware.uuid && hardware.uuid===m.uuid,"IDENTITY_CHANGED","VMX 身份已变化，需重新登记");
    if(!this.services.read)ensure(normalize(await realpath(m.vmx))===normalize(m.vmx),"IDENTITY_CHANGED","VMX 真实路径已改变");
    return t;
  }
  async invoke(tool:string,input:unknown,context?:Partial<Context>):Promise<Input>{
    ensure(input && typeof input==="object" && !Array.isArray(input),"INVALID_ARGUMENT","参数必须为对象");
    const a=input as Input;
    ensure(Buffer.byteLength(JSON.stringify(a))<=1024*1024,"REQUEST_TOO_LARGE","请求超过 1 MiB");
    const ctx:Context={...context,deadline:Math.min(context?.deadline??Infinity,Date.now()+(typeof a.timeoutMs==="number"?a.timeoutMs:["vm.install","iso.fetch"].includes(a.action)?600000:30000))};
    remaining(ctx);
    const c=this.services.load();
    let result:Input;
    switch(tool){
      case "find":result=await this.find(c,parse(findSchema,a),ctx);break;
      case "inspect":
        if(a.kind==="doctor"){
          parse(inspectDoctor,a);
          const m=a.vmId?this.registered(c,a.vmId):undefined;
          result={runtime:process.version,sqlite:process.versions.sqlite,client:this.client,vmrun:await access(c.vmrun).then(()=>true,()=>false),registered:c.machines.filter(x=>this.can(x,"inspect")).length,guestProfile:m?.profile?c.profiles[m.profile].kind:null,guestVerified:!!m?.guestBinding};
          break;
        }
        result=await this.call(c,extract("inspect",a),ctx);break;
      case "run":result=await this.call(c,extract("run",a),ctx);break;
      case "workflow":result=await this.workflow(c,parse(flowSchema,a),ctx);break;
      default:throw new Fault("OP_UNSUPPORTED","未知工具");
    }
    return {ok:true,...result};
  }
  private async find(c:Config,a:Input,ctx:Context):Promise<Input>{
    const m=a.vmId?this.registered(c,a.vmId):undefined;
    if(a.kind==="operations"||a.kind==="capabilities"){
      const profile=m?.profile?c.profiles[m.profile]:undefined;
      const ops=[...definitions].filter(([op])=>!a.op||a.op===op).map(([op,d])=>{
        const allowed=m?this.can(m,d.permission):undefined;
        let reason:string|undefined;
        if(m && !allowed)reason="PERMISSION_DENIED";
        else if(m&&(m.vmId==="_fleet"&&!["fleet","iso.fetch","vm.create","vm.install","operation"].includes(op)||m.vmId!=="_fleet"&&["fleet","iso.fetch","vm.create","vm.install"].includes(op)))reason="VM_TARGET_REQUIRED";
        else if(m&&d.permission==="manage"&&!c.fleet?.clients.includes(this.client))reason="PERMISSION_DENIED";
        else if(m&&d.route==="guest"){
          if(!profile)reason="GUEST_CHANNEL_REQUIRED";
          else if(profile.kind==="bridge-v2")reason="UPGRADE_REQUIRED";
          else if(profile.kind==="ssh"&&["bridge.maintenance","guest.operation"].includes(op))reason="UNSUPPORTED";
          else if(op==="job.start"&&!this.can(m,"command")||op.startsWith("desktop.")&&!this.can(m,"gui")||op.startsWith("gui")&&profile.kind==="ssh"&&!this.can(m,"desktop"))reason="PERMISSION_DENIED";
          else if(!m.guestBinding)reason="PAIRING_REQUIRED";
        }
        return {...describe(op,d,!!a.op),allowed:reason==="PERMISSION_DENIED"||reason==="VM_TARGET_REQUIRED"?false:allowed,reason,readiness:"not_probed"};
      });
      return {operations:ops};
    }
    if(a.kind==="profiles")return {profiles:c.machines.filter(x=>this.can(x,"inspect")&&x.profile&&(!m||m===x)).map(x=>({vmId:x.vmId,profile:x.profile,kind:c.profiles[x.profile!].kind,verified:!!x.guestBinding}))};
    const cache:Index=await this.index(c,ctx,a.refresh);
    const q=a.query?.toLowerCase();
    const visible=cache.items.filter(x=> (!x.m||this.can(x.m,"inspect")) && (!m||x.m===m) && (a.running===undefined||x.listed===a.running) && (a.includeOffline!==false||x.listed===true) &&
      (!q||x.name.toLowerCase().includes(q)||x.m?.vmId.toLowerCase().includes(q)));
    const offset=a.offset??0,limit=a.limit??20;
    return {ageMs:Date.now()-cache.at,warnings:cache.warnings,total:visible.length,next:offset+limit<visible.length?offset+limit:null,
      machines:visible.slice(offset,offset+limit).map(x=>({vmId:x.m?.vmId,alias:x.name,registered:!!x.m,candidateId:x.m?undefined:digest(normalize(x.path)).slice(0,16),issue:x.error,listed:x.listed}))};
  }
  private async call(c:Config,{op,def,a}:{op:string;def:Def;a:Input},ctx:Context):Promise<Input>{
    const m=this.registered(c,a.vmId,def.permission);
    if(op==="operation")return this.db.receipt(m.vmId,this.client,a.operationId);
    const entry=m.vmId==="_fleet";
    ensure(entry===["fleet","vm.create","vm.install","iso.fetch"].includes(op),"VM_TARGET_REQUIRED","创建和模板操作请选择 _fleet，其余操作须指定实际目标");
    if(def.permission==="manage")ensure(c.fleet?.clients.includes(this.client),"PERMISSION_DENIED","未获专用目录管理权限");
    if(op==="fleet"){
      const current=this.db.observe(m.vmId,machineDigest(c,m));
      return {vmId:m.vmId,generation:current.generation,frozen:current.frozen,templates};
    }
    if(op==="disconnect"){
      ensure(this.connections.get(a.sessionId)?.vmId===m.vmId,"SESSION_INVALID","只能断开本次会话");
      await this.release(a.sessionId);return {disconnected:true};
    }
    const t=entry?this.db.observe(m.vmId,machineDigest(c,m)):await this.resolve(c,m,ctx,def.change||op==="connect"||op==="snapshot.prepare_delete");
    if(op==="transfer")return this.db.transfer(t,this.client,a.transferId)!;
    const status=async()=>{
      const s=await this.host(c,m,"status",{},ctx);
      const fresh=this.db.observePower(t,s.powerState,s.evidence?.blocker==="TIMEOUT"&&s.evidence?.listed!==false);
      return {...s,generation:fresh.generation,vmId:m.vmId,frozen:fresh.frozen};
    };
    if(op==="status")return status();
    if(a.generation!==undefined) ensure(t.generation===a.generation,"STALE_GENERATION","请重新查询当前机器状态");
    const profile=m.profile?c.profiles[m.profile]:undefined;
    if(def.route==="guest"){
      ensure(profile,"GUEST_CHANNEL_REQUIRED","尚未登记客户机通道");
      if(op==="job.start")this.registered(c,m.vmId,"command");
      if(op.startsWith("desktop."))this.registered(c,m.vmId,"gui");
      if(op.startsWith("gui")&&profile.kind==="ssh")this.registered(c,m.vmId,"desktop");
      if(op==="connect"){
        ensure(!a.channel||profile.kind===a.channel,"CHANNEL_MISMATCH","不允许切换通道");
        ensure(!a.waitForReady||profile.kind==="bridge","UNSUPPORTED","waitForReady 仅用于已配对的 Bridge v3");
        const s=await status();
        ensure(s.powerState!=="unknown","POWER_UNVERIFIED","尚无可靠的电源证据，请重新检查状态",{powerState:s.powerState,evidence:s.evidence,generation:s.generation});
        ensure(s.generation===a.generation,"STALE_GENERATION","运行状态发生变化");
        ensure(s.powerState==="running","VM_NOT_RUNNING","虚拟机没有运行证据，不会自动开机",{powerState:s.powerState});
        ensure(m.guestBinding||profile.kind==="bridge-v2","PAIRING_REQUIRED","先在本机核对并登记客户机身份");
        const sessionId=randomUUID();
        try{
          const info=await this.guest(profile,"connect",{sessionId,...(a.waitForReady?{waitForReady:true}:{}),
            ...(profile.kind==="ssh"&&this.can(m,"desktop")&&this.can(m,"gui")?{enableDesktop:true}:{}),
            ...(profile.kind==="ssh"&&this.can(m,"jobs")&&this.can(m,"command")?{enableJobs:true}:{})},ctx);
          if(profile.kind==="bridge-v2")return {upgradeRequired:true,ready:false,reachable:!!info.reachable,capabilities:[]};
          ensure(info.ready!==false&&info.identity&&info.binding===m.guestBinding,"IDENTITY_CHANGED","来宾身份与本机登记不匹配");
          this.assertCurrent(c,m);
          const generation=this.db.openSession(t,this.instance,sessionId,info.identity);
          this.connections.set(sessionId,{profile,vmId:m.vmId,capabilities:info.capabilities??[],expires:Date.now()+900000});
          return {vmId:m.vmId,sessionId,generation,...connectionResult(profile,info)};
        }catch(e){
          if(!ctx.signal?.aborted&&Date.now()<ctx.deadline)
            await this.guest(profile,"disconnect",{sessionId},{deadline:Math.min(ctx.deadline,Date.now()+1000),signal:ctx.signal}).catch(()=>{});
          throw e;
        }
      }
    }
    if(def.session) {
      const active=this.connections.get(a.sessionId);
      ensure(active&&active.vmId===m.vmId,"SESSION_INVALID","没有目标对应的任务连接");
      a.expectedIdentity=this.db.session(t,this.instance,a.sessionId);
      active.expires=Date.now()+900000;
    }
    const run=async(context:Context):Promise<Input>=>{
      remaining(context);
      let out;
      try{
        if(def.permission==="manage")out=await manage(c,entry?undefined:m,op,a,context,this.services.replace,this.services.fleetRunner);
        else {
          if(op==="desktop.observe"||op==="desktop.capture")await context.beforeDispatch?.();
          out=def.route==="host"?await this.host(c,m,op,a,context):await this.guest(profile!,op==="guest.operation"?"operation":op,a,context);
        }
      }catch(e){
        if(def.session&&["IDENTITY_CHANGED","SESSION_INVALID","SESSION_EXPIRED","GUEST_IDENTITY_CHANGED"].includes(failure(e).code))await this.release(a.sessionId);
        throw e;
      }
      ensure(out?.ok!==false && (op==="job.status"||op==="job.cancel"||!out?.timedOut && (out?.exitCode==null||out.exitCode===0)),"GUEST_FAILED","后端返回失败",{exitCode:out?.exitCode});
      if(op==="desktop.act"&&out.verified===false){
        // A matched reply can prove that the driver dispatched a bounded input
        // and observed an unchanged window. This is distinct from losing the reply.
        ensure(out.launchId===a.launchId&&out.previousRevision===a.revision&&out.actionType===a.actionType&&
          typeof out.revision==="string"&&/^[0-9a-f]{64}$/.test(out.revision)&&out.changed===false,
          "EFFECT_UNVERIFIED","桌面动作缺少可核实的窗口回执");
      }
      return asObj(out);
    };
    if(!def.change){
      const out=await run(ctx);
      this.assertCurrent(c,m);this.db.check(t);
      return {...out,vmId:m.vmId,generation:t.generation};
    }
    return this.change(c,m,t,op,a,ctx,run);
  }
  private assertCurrent(c:Config,m:Machine){
    const latest=this.services.load(),updated=m.vmId==="_fleet"?fleetTarget(latest):latest.machines.find(x=>x.vmId===m.vmId);
    ensure(updated&&machineDigest(c,m)===machineDigest(latest,updated),"STALE_GENERATION","登记版本已变化");
  }
  private async change(c:Config,m:Machine,t:Target,op:string,a:Input,ctx:Context,run:(context:Context)=>Promise<Input>){
    const {approvalId,timeoutMs,...args}=a;
    const binding=digest(args);
    const diagnostic=op==="command"&&m.profile&&c.profiles[m.profile]?.kind==="bridge"&&a.program!=="hostname";
    const needs=risky(op,a)||!!diagnostic;
    if(needs&&!approvalId){
      const {name,nodeId,treeVersion,app,launchId,mode,seconds,path,hostPath,expectedSha256,overwrite,requestId,action,changeTarget,recoveryTarget,necessity}=a;
      let snapshotPath:string[]|undefined;
      if(op==="snapshot.delete"||op==="snapshot.revert"){
        const verified=op==="snapshot.delete"?await this.host(c,m,"snapshot.prepare_delete",{name},ctx):await this.host(c,m,"snapshot.tree",{},ctx);
        const match=op==="snapshot.delete"?verified:verified.nodes.find((node:Input)=>node.id===nodeId);
        ensure(match && (match.nodeId??match.id)===nodeId && verified.treeVersion===treeVersion && match.name===name,"SNAPSHOT_CHANGED","节点或树版本发生变化，请重新读取快照树");
        snapshotPath=match.path;
      }
      const describe=["newId","guestOS","template","diskGB","memoryMB","cpus","firmware","network","segment","index","iso","seedIso","serial","slot","program","durationMs","targetOperationId","revision","actionType","key","x","y","toX","toY","delta"];
      const preview={alias:m.alias,action,requestId,name,nodeId,treeVersion,snapshotPath,mode,app,launchId,seconds,path,hostPath,expectedSha256,overwrite,changeTarget,recoveryTarget,necessity,requestHash:binding,
        ...Object.fromEntries(describe.filter(k=>Object.hasOwn(a,k)).map(k=>[k,a[k]])),
        ...(a.newId?{clients:c.fleet?.clients}:{}),...(a.text!==undefined?{textLength:a.text.length}:{}),...(a.argv?{argumentCount:a.argv.length}:{})};
      throw new Fault("APPROVAL_REQUIRED","请通过本机管理命令独立确认此操作，再以原参数和 approvalId 调用",this.db.preview(t,this.client,binding,preview));
    }
    const begin=this.db.begin(t,this.client,a.requestId,op,binding,needs?approvalId:undefined);
    const operationId=begin.operationId;
    if(begin.replayed){
      const receipt=this.db.receipt(m.vmId,this.client,operationId);
      ensure(receipt.phase==="verified","REPLAY_BLOCKED","仅返回原操作记录，未再次派发",receipt);
      return {...receipt,replayed:true};
    }
    const controller=new AbortController();
    const signal=ctx.signal?AbortSignal.any([ctx.signal,controller.signal]):controller.signal;
    const timer=setInterval(()=>{try{if(!this.db.renew(operationId))controller.abort();}catch{controller.abort();}},10000);
    timer.unref();
    let dispatched=false,generation=t.generation;
    const next:Context={...ctx,signal,beforeDispatch:async()=>{
      remaining(next);
      this.assertCurrent(c,m);
      if(m.vmId!=="_fleet")ensure((await this.read(m.vmx)).uuid===m.uuid,"IDENTITY_CHANGED","即将派发时 VM 身份变化");
      if(a.sessionId)this.db.session(t,this.instance,a.sessionId);
      remaining(next);
      generation=this.db.dispatch(t,operationId,binding,needs?approvalId:undefined,this.client,changedPower.has(op));
      dispatched=true;
      this.cache=undefined;
    }};
    try{
      a.operationId=operationId;
      if(op==="file.upload"||op==="file.download"){
        const transferId=a.transferId??operationId;
        a.autoGeneratedTransferId=a.transferId===undefined;
        a.transferId=transferId;
        const key=digest([op,a.path,a.hostPath,a.expectedSha256,a.overwrite,m.guestBinding]);
        const update=(n:number,total:number)=>this.db.transfer(t,this.client,transferId,key,n,total);
        update(0,0);
        next.progress=(n,total)=>{update(n,total);ctx.progress?.(n,total);};
      }
      const data=await run(next);
      ensure(dispatched||data.dispatched===false||data.unchanged===true,"DISPATCH_GUARD_MISSING","驱动未调用派发检查或确认操作未执行");
      if(op==="desktop.act"&&data.verified===false&&dispatched){
        this.db.finish(t.id,operationId,"unobserved","NO_VISIBLE_CHANGE",{launchId:a.launchId,actionType:a.actionType,revision:data.revision});
        return {...data,vmId:t.id,operationId,generation,phase:"unobserved",effect:"unobserved",retryable:false,
          next:{tool:"Agent_VMware_run",action:"desktop.observe",launchId:a.launchId}};
      }
      const summary={exitCode:data.exitCode,bytes:data.bytes,sha256:data.sha256,launchId:data.launchId,powerState:data.powerState,transferId:a.transferId,newId:data.newId,jobId:data.jobId,backup:data.backup,rollback:data.rollback,diskGB:data.diskGB,previousDiskGB:data.previousDiskGB};
      this.db.finish(t.id,operationId,"verified",null,summary);
      return {...data,vmId:t.id,operationId,transferId:a.transferId,generation,phase:"verified"};
    }catch(e){
      const err=failure(e);
      const unknown=dispatched&&!["desktop.observe","desktop.capture"].includes(op)&&(privateErrors.has(err.code)||err.details.effect==="unknown"||err.details.phase==="dispatched"||/TIMEOUT|UNCERTAIN|TRANSPORT|GUEST_IO|DISCONNECT/.test(err.code));
      this.db.finish(t.id,operationId,unknown?"unknown":"failed",err.code);
      throw new Fault(unknown?"EFFECT_UNVERIFIED":err.code,err.message,{...err.details,operationId,vmId:t.id,transferId:a.transferId,generation,phase:unknown?"dispatched":"failed",cause:err.details.cause??err.code,effect:unknown?"unknown":dispatched?"failed":"none",retryable:false,next:{tool:"Agent_VMware_inspect",kind:"operation",vmId:t.id,operationId}});
    }finally{
      clearInterval(timer);
      if(generation!==t.generation)await Promise.all([...this.connections.entries()].filter(([,v])=>v.vmId===t.id).map(([sid])=>this.release(sid)));
    }
  }
  private async workflow(c:Config,a:Input,ctx:Context){
    const m=this.registered(c,a.vmId);
    ensure(m.vmId!=="_fleet","WORKFLOW_ACTION_BLOCKED","管理操作仅限单步审批");
    const t=this.db.observe(m.vmId,machineDigest(c,m));
    ensure(a.generation===t.generation,"STALE_GENERATION","工作流代次已变化");
    const key=digest([t.id,this.client,a.requestId]);
    if(a.action==="cancel"){
      const completed=this.db.workflow(t,this.client,key,"","cancel");
      this.jobs.get(key)?.abort();
      return {phase:"cancel_requested",completed};
    }
    ensure(a.steps?.length,"INVALID_ARGUMENT","需要完整步骤清单");
    const names=new Set<string>();
    const prepared=a.steps.map((step:Input,i:number)=>{
      const {op,id:stepId,expect,...args}=step;
      parse(id,stepId);
      ensure(!names.has(stepId),"INVALID_ARGUMENT","步骤名必须唯一");names.add(stepId);
      ensure(!["action","kind","timeoutMs","sessionId","vmId","generation","requestId","approvalId","__proto__"].some(k=>Object.hasOwn(args,k)),"INVALID_ARGUMENT","步骤不能重定向目标或携带额外授权");
      if(expect!==undefined)ensure(expect&&typeof expect==="object"&&!Array.isArray(expect)&&Object.keys(expect).length>0&&Object.values(expect).every(x=>["boolean","string","number"].includes(typeof x)),"INVALID_ARGUMENT","条件必须为简单字段比较");
      if(op==="wait"){
        ensure(!Object.keys(args).length&&expect?.ready===true&&typeof expect.capability==="string","INVALID_ARGUMENT","wait 需要 capability 和 ready=true");
        const cap=definitions.get(expect.capability);
        ensure(cap?.session&&this.can(m,cap.permission)&&a.sessionId,"PERMISSION_DENIED","会话没有所需能力");
        return {stepId,expect};
      }
      const d=definitions.get(op);
      ensure(d && !risky(op,args) && !["connect","disconnect","snapshot.prepare_delete","job.cancel"].includes(op)&&(!d.change||["file.write","file.upload","file.download","command"].includes(op)),"WORKFLOW_ACTION_BLOCKED","高影响动作、会话变更和电源操作须单独执行");
      this.registered(c,m.vmId,d.permission);
      const payload:Input={...args,[d.tool==="run"?"action":"kind"]:op,vmId:m.vmId};
      if(d.session)Object.assign(payload,{sessionId:a.sessionId,generation:t.generation});
      if(d.change)Object.assign(payload,{requestId:digest([key,i]),generation:t.generation});
      return {stepId,expect,item:extract(d.tool,payload)};
    });
    if(a.action==="plan")return {validated:true,steps:[...names],changes:prepared.filter((p:any)=>p.item?.def.change).length};
    ensure(!this.jobs.has(key),"BUSY","该工作流正在运行");
    const fp=digest(a.steps);
    let completed=this.db.workflow(t,this.client,key,fp,a.action);
    const controller=new AbortController();this.jobs.set(key,controller);
    const context={...ctx,signal:ctx.signal?AbortSignal.any([ctx.signal,controller.signal]):controller.signal};
    const results:Input[]=[];
    try{
      for(let i=0;i<prepared.length;i++){
        const {stepId,item,expect}=prepared[i];
        const prior=i<completed;
        if(prior&&item?.def.change){
          // A previous write must have a verifiable postcondition. Never replay an arbitrary command.
          ensure(item.op==="file.write"&&expect?.sha256,"RESUME_UNVERIFIED","已执行写操作缺少可再次核实的文件摘要");
          const probe=extract("inspect",{kind:"file.stat",vmId:m.vmId,generation:t.generation,sessionId:a.sessionId,path:item.a.path});
          const current=await this.call(c,probe,context);
          ensure(current.sha256===expect.sha256,"RESUME_UNVERIFIED","已完成写入的文件摘要发生变化");
          continue;
        }
        remaining(context);
        this.assertCurrent(c,m);
        this.db.workflow(t,this.client,key,fp,"resume");
        let data:Input;
        if(!item){
          this.db.session(t,this.instance,a.sessionId);
          const active=this.connections.get(a.sessionId);
          ensure(active&&active.capabilities.includes(expect.capability),"CAPABILITY_UNAVAILABLE","当前会话不具备该能力");
          data={ready:true,capability:expect.capability};
        }else {
          data=await this.call(c,item,context);
          ensure(!data.replayed,"RESUME_UNVERIFIED","已派发的步骤需要核对原回执，不会自动重发");
        }
        if(expect)ensure(Object.entries(expect).every(([k,v])=>Object.hasOwn(data,k)&&data[k]===v),"CONDITION_FAILED","步骤结果未达到预期",{stepId});
        if(prior)continue;
        this.db.completeStep(key,i);completed=i+1;
        results.push({stepId,result:data});
        ensure(Buffer.byteLength(JSON.stringify(results))<=1024*1024,"RESPONSE_LIMIT","工作流结果过大，请拆分读取");
        ctx.progress?.(completed,prepared.length);
      }
      return {phase:"verified",completed,results};
    }catch(e){
      const err=failure(e);throw new Fault(err.code,err.message,{...err.details,completed,stoppedBefore:prepared[completed]?.stepId,workflow:a.requestId});
    }finally{this.jobs.delete(key);}
  }
}
interface Item{path:string;uuid?:string;m?:Machine;name:string;error?:string;listed:boolean|null}
interface Index{at:number;items:Item[];revision:string;warnings:string[]}
