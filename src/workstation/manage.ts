import {ensure,Fault,failure,execFileBounded,type Context} from "../common.js";
import {type Config,type Machine,type Right,validate} from "../config.js";
import {fleet} from "./fleet.js";
import {paths} from "./fleet-files.js";
import {installAlpine,fetchAlpine,alpine} from "./alpine.js";

export const templates=[alpine];
export function fleetTarget(c:Config):Machine{
  ensure(c.fleet,"FLEET_DISABLED","请在本机使用 fleet-init 指定独立管理目录和客户端");
  return {vmId:"_fleet",alias:"Fleet",uuid:"0".repeat(32),vmx:c.fleet.root,protected:[],
    grants:Object.fromEntries(c.fleet.clients.map(client=>[client,["inspect","manage"] as Right[]]))};
}
export async function manage(c:Config,m:Machine|undefined,op:string,a:Record<string,any>,ctx:Context,
    replace?: (previous:Config,updated:Config)=>void,runner=execFileBounded){
  ensure(c.fleet&&ctx.beforeDispatch,"FLEET_DISABLED","必须启用独立管理目录并确认请求");
  const {root,clients}=c.fleet;
  if(op==="iso.fetch"){
    await ctx.beforeDispatch();
    return fetchAlpine(root,ctx);
  }
  const install=op==="vm.install";
  if(!install&&op!=="vm.clone"&&op!=="vm.create")return fleet(c,m,op,a,ctx,root,runner);
  ensure(replace,"CONFIG_INVALID","无登记写入通道");
  const vmId=a.newId,location=paths(root,vmId);
  ensure(c.machines.length<256&&!c.machines.some(x=>[x.vmId,x.alias].some(v=>v.toLowerCase()===vmId.toLowerCase()))&&
    (!install||!Object.hasOwn(c.profiles,vmId)),"VM_EXISTS","目标已登记、配置冲突或机器数已达上限");
  const rights:Right[]=["inspect","power","snapshot","manage"];
  const next=structuredClone(c);
  const grant=(uuid:string):Machine=>({vmId,alias:vmId,vmx:location.vmx,uuid,protected:[],grants:Object.fromEntries(clients.map(client=>[client,[...rights]]))});
  const save=()=>{
    try{replace(c,validate(next));}
    catch(error){throw new Fault("EFFECT_UNVERIFIED","已创建，登记写入失败，请核对独立目录",{cause:failure(error).code,newId:vmId});}
  };
  if(install){
    const {profile,binding,result}=await installAlpine(c,location,ctx);
    rights.push("connect","read","write","command","jobs");
    next.profiles[vmId]=profile;
    next.machines.push({...grant(result.uuid),profile:vmId,guestBinding:binding});
    save();
    return {...result,registered:true,paired:true};
  }
  const result=await fleet(c,m,op,a,ctx,root,runner);
  ensure(result.uuid,"EFFECT_UNVERIFIED","创建结果缺少机器身份");
  next.machines.push(grant(result.uuid));save();
  return {...result,registered:true,paired:false};
}
