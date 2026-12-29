import {randomUUID,randomBytes,createHash} from "node:crypto";
import {mkdir,stat,readFile,writeFile,rm,statfs} from "node:fs/promises";
import {networkInterfaces,freemem} from "node:os";
import {isIPv4} from "node:net";
import path from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {type Config} from "../config.js";
import {Fault,ensure,remaining,failure,execFileBounded,type Context} from "../common.js";
import {guestCall} from "../guest/index.js";
import {Workstation,readVmx} from "./index.js";
import {checked,media,vacant,type Location} from "./fleet-files.js";
import {fleet} from "./fleet.js";
import {alpineSeed,bootImage} from "./alpine-seed.js";

export const alpine={template:"alpine-virt-3.23.4",iso:"alpine-virt-3.23.4-x86_64.iso",bytes:70254592,
  sha256:"f802033362595ad55de7bce00c500c51a756c94e229768afdcf7e68e49994c48",
  network:"hostonly",memoryMB:512,cpus:1,diskGB:1,mode:"diskless-persistent-workspace"};
const system=path.join(process.env.SystemRoot??"C:\\Windows","System32");
const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const exclusive={flag:"wx",mode:0o600,flush:true};
async function execute(exe:string,args:string[],ctx:Context,step:string){
  const r=await execFileBounded(exe,args,ctx,{maxBytes:8192});
  ensure(!r.code,"INSTALL_TOOL_FAILED","安装依赖执行失败",{step,exitCode:r.code});
  return r.stdout;
}
async function verifiedIso(file:string){
  await checked(file,"file");
  ensure((await stat(file)).size===alpine.bytes,"MEDIA_INVALID","镜像大小异常");
  const b=await readFile(file);
  ensure(hash(b)===alpine.sha256,"MEDIA_INVALID","镜像摘要不符");
  return b;
}
async function getMedia(root:string,ctx:Context){
  await checked(root,"dir");
  const dir=path.join(root,"media"),file=path.join(dir,alpine.iso);
  await mkdir(dir,{recursive:true});await checked(dir,"dir");
  try{return {cached:true,bytes:await verifiedIso(file)};}
  catch(e:any){if(e.code!=="ENOENT")throw e;}
  const tmp=path.join(dir,randomUUID()+".partial");
  try{
    const url="https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/"+alpine.iso;
    for(let attempt=0;attempt<3;attempt++){
      const r=await execFileBounded(path.join(system,"curl.exe"),["-q","-fsS","--proto","=https","--max-time","120",
        "--max-filesize",String(alpine.bytes),...(attempt?["-C","-"]:[]),"-o",tmp,url],ctx,{maxBytes:4096});
      const size=await stat(tmp).then(s=>s.size,()=>0);
      if(size===alpine.bytes)break;
      ensure(size>0&&size<alpine.bytes&&r.code!==0&&attempt<2,"DOWNLOAD_FAILED","未能下载完整官方镜像",{exitCode:r.code});
    }
    const bytes=await verifiedIso(tmp);
    await writeFile(file,bytes,exclusive);
    return {cached:false,bytes};
  }finally{await rm(tmp,{force:true});}
}
export async function fetchAlpine(root:string,ctx:Context){
  const {cached}=await getMedia(root,ctx);
  return {...alpine,cached,verified:true};
}
export function fallbackAddress(nonce:string,interfaces=networkInterfaces()){
  const adapters=Object.entries(interfaces).filter(([k])=>/\bVMnet1$/i.test(k))
    .flatMap(([,list])=>list??[]).filter(v=>v.family==="IPv4"&&v.netmask==="255.255.255.0");
  if(adapters.length!==1)return "";
  const host=adapters[0].address;
  if(!/^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host))return "";
  const guest=host.slice(0,host.lastIndexOf(".")+1)+(24+parseInt(nonce.slice(0,8),16)%88);
  return guest===host?"":guest;
}
export function parseSerial(log:string,nonce:string,interfaces=networkInterfaces()){
  const m=log.match(/(?:^|[\r\n])AVM1 ([a-f0-9]{32}) ([\d.]+) (ssh-ed25519 [a-zA-Z0-9+/]{68})[\r\n]/);
  if(!m)return;
  const [,actual,host,key]=m;
  const ip=(s:string)=>s.split(".").reduce((n,b)=>n*256+Number(b),0);
  const match=Object.entries(interfaces).some(([name,list])=>/\bVMnet1$/i.test(name)&&list?.some(v=>{
    const mask=ip(v.netmask),address=ip(host);
    return v.family==="IPv4"&&v.address!==host&&(address&mask)===(ip(v.address)&mask)&&
      (address&~mask)!==0&&(address&~mask)!==~mask;
  }));
  ensure(actual===nonce&&isIPv4(host)&&match&&key.startsWith("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI"),"PAIRING_REQUIRED","串口证据与本次安装或 VMnet1 不匹配");
  return {host,key};
}
async function receipt(target:Location,nonce:string,ctx:Context){
  const file=path.join(target.dir,"serial.log");
  const until=Math.min(ctx.deadline,Date.now()+140000);
  while(Date.now()<until){
    remaining(ctx);
    try{
      await checked(file,"file");
      ensure((await stat(file)).size<2*1024*1024,"OUTPUT_ERROR","串口记录过大");
      const log=await readFile(file,"utf8");
      const error=log.match(/AVM-FAIL (\w+)/);
      ensure(!error,"INSTALL_FAILED","来宾安装服务拒绝继续",{step:error?.[1]});
      const data=parseSerial(log,nonce);
      if(data)return data;
    }catch(e:any){if(!["ENOENT","EBUSY"].includes(e.code))throw e;}
    await wait(500,undefined,{signal:ctx.signal});
  }
  throw new Fault("INSTALL_TIMEOUT","未收到本次启动的串口证据");
}
async function privateDirectory(root:string,ctx:Context){
  await mkdir(root,{mode:0o700});await checked(root,"dir");
  const who=await execute(path.join(system,"whoami.exe"),["/user","/fo","csv","/nh"],ctx,"account");
  const sid=who.match(/\bS-1-5-[0-9-]+/)?.[0];
  ensure(sid,"INSTALL_ACCOUNT","无法识别当前本机用户");
  await execute(path.join(system,"icacls.exe"),[root,"/inheritance:r","/grant:r","*"+sid+":(OI)(CI)F"],ctx,"private-directory");
}
export async function installAlpine(c:Config,target:Location,ctx:Context){
  const {root,vmId,vmx}=target;
  await vacant(target);
  const fs=await statfs(root);
  ensure(fs.bsize*fs.bavail>=2**31&&freemem()>=640*1024**2,"RESOURCES_LOW","至少需要 2 GiB 可用磁盘及 640 MiB 可用内存");
  ensure(!/[%\r\n"\$]/.test(root)&&ctx.beforeDispatch,"FLEET_PATH_UNSAFE","专用目录必须适合 OpenSSH 配置");
  const nonce=randomBytes(16).toString("hex");
  const iso="boot-"+vmId+".iso",seedIso="seed-"+vmId+".iso";
  const folder=path.join(root,"private-"+vmId),keyFile=path.join(folder,"id_ed25519");
  const seed=path.join(folder,"seed"),hostRoot=path.join(folder,"exchange");
  await ctx.beforeDispatch();
  let created=false,stage="download";
  try{
    const {bytes}=await getMedia(root,ctx);
    stage="key";
    await privateDirectory(folder,ctx);
    await mkdir(seed);await mkdir(hostRoot);
    await execute(path.join(system,"OpenSSH","ssh-keygen.exe"),["-q","-t","ed25519","-N","","-C","avm","-f",keyFile],ctx,"keygen");
    const pub=(await readFile(keyFile+".pub","utf8")).trim().split(" ").slice(0,2).join(" ");
    stage="media";
    await writeFile(path.join(seed,"avm.apkovl.tar.gz"),alpineSeed(pub,nonce,fallbackAddress(nonce)),exclusive);
    const out=path.join(folder,"seed.iso");
    await execute(path.join(path.dirname(c.vmrun),"mkisofs.exe"),["-r","-J","-o",out,seed],ctx,"seed");
    await writeFile(path.join(root,"media",seedIso),await readFile(out),exclusive);
    await writeFile(path.join(root,"media",iso),bootImage(bytes),exclusive);
    const mediaIdentity=async()=>Promise.all([iso,seedIso].map(async name=>(await media(root,name)).identity));
    const before=await mediaIdentity();
    const inner={...ctx,beforeDispatch:async()=>{remaining(ctx);}};
    stage="create";
    const initial=await fleet(c,undefined,"vm.create",{newId:vmId,guestOS:"other6xlinux-64",cpus:alpine.cpus,memoryMB:alpine.memoryMB,
      diskGB:alpine.diskGB,network:"hostonly",iso,seedIso,serial:true},inner,root);
    created=true;
    const uuid=initial.uuid;
    ensure(uuid,"IDENTITY_CHANGED","新建机器没有唯一身份");
    const verify=async()=>{
      ensure((await readVmx(vmx)).uuid===uuid,"IDENTITY_CHANGED","新机身份已变化");
      ensure(JSON.stringify(before)===JSON.stringify(await mediaIdentity()),"MEDIA_CHANGED","启动介质已改变");
    };
    const ws=new Workstation(c.vmrun,undefined,{vmcli:c.vmcli});
    stage="power";
    await ws.call(vmx,"power.start",{},{...inner,beforeDispatch:verify});
    stage="boot";
    const {host,key}=await receipt(target,nonce,ctx);
    await verify();
    stage="pair";
    const alias="avm"+nonce.slice(0,12),knownHosts=path.join(folder,"known_hosts"),sshConfig=path.join(folder,"config");
    await writeFile(knownHosts,host+" "+key+"\n",exclusive);
    await writeFile(sshConfig,'Host '+alias+'\n HostName '+host+'\n User avm\n IdentitiesOnly yes\n IdentityAgent none\n IdentityFile "'+keyFile.replaceAll("\\","/")+'"\n',exclusive);
    const profile={kind:"ssh" as const,alias,knownHosts,sshConfig,hostRoot,workspace:"/srv/avm/home/work"};
    const sessionId=randomUUID();
    try{
      const info=await guestCall(profile,"connect",{sessionId},inner);
      const args={sessionId,expectedIdentity:info.identity};
      const check=await guestCall(profile,"command",{...args,program:"id",argv:["-un"]},inner);
      ensure(check.stdout?.trim()==="avm"&&info.binding,"PAIRING_REQUIRED","来宾账户核对失败");
      await guestCall(profile,"files",{...args,path:"workspace:/"},inner);
      await verify();
      return {profile,binding:info.binding as string,result:{...initial,newId:vmId,uuid,powerState:"running",mode:alpine.mode,template:alpine.template,account:"avm",workspaceVerified:true}};
    }finally{await guestCall(profile,"disconnect",{sessionId},{deadline:Date.now()+1500}).catch(()=>{});}
  }catch(e){
    const fault=failure(e);
    throw new Fault("EFFECT_UNVERIFIED","安装未完成，请核对本次独立目录、开机状态与串口日志，禁止自动重试",
      {created,newId:vmId,stage,cause:fault.code,step:fault.details.step,exitCode:fault.details.exitCode,reason:fault.details.reason});
  }
}
