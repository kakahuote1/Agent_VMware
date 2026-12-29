import {z} from "zod";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {homedir} from "node:os";
import {mkdirSync,readFileSync,writeFileSync,renameSync,rmSync,openSync,closeSync,existsSync,lstatSync,realpathSync} from "node:fs";
import {Fault,ensure,digest} from "./common.js";

export const id=z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/).refine(v=>!["constructor","prototype","__proto__"].includes(v));
export const label=z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f\x7f]+$/);
const absolute=z.string().min(1).max(3000).refine(s=>path.isAbsolute(s)&&!s.startsWith("\\\\")&&!s.startsWith("//")&&!s.includes("\0"));
export const rights=["inspect","power","snapshot","connect","read","write","command","gui","maintenance","desktop","manage","jobs"] as const;
export type Right=typeof rights[number];
const profile=z.strictObject({
  kind:z.enum(["ssh","bridge","bridge-v2"]),workspace:z.string().min(1).max(2048),hostRoot:absolute,
  alias:id.optional(),sshConfig:absolute.optional(),knownHosts:absolute.optional(),
  xvfbPath:z.string().max(1024).regex(/^\/(?:[A-Za-z0-9_.-]+\/)+Xvfb$/).refine(p=>!p.split("/").some(s=>s==="."||s==="..")).optional(),
  host:z.string().max(100).optional(),port:z.number().int().min(1).max(65535).optional(),
  serverSha256:z.string().regex(/^[a-f0-9]{64}$/i).optional(),certFile:absolute.optional(),keyFile:absolute.optional(),
  maxTransferBytes:z.number().int().min(1).max(2**40).optional()
});
const machine=z.strictObject({
  vmId:id,alias:label,vmx:absolute,uuid:z.string().regex(/^[a-f0-9]{32}$/),profile:id.optional(),guestBinding:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  grants:z.record(id,z.array(z.enum(rights))),protected:z.array(label).default([])
});
export type Machine=z.infer<typeof machine>;
export const schema=z.strictObject({
  schemaVersion:z.literal(1),
  fleet:z.strictObject({root:absolute,clients:z.array(id).min(1).max(64)}).optional(),
  vmrun:absolute,vmcli:absolute.refine(v=>path.basename(v).toLowerCase()==="vmcli.exe").optional(),profiles:z.record(id,profile),machines:z.array(machine).max(256)
});
export type Config=z.infer<typeof schema>;
export function normalize(file:string){return path.normalize(file).toLowerCase();}
export function validate(raw:unknown):Config {
  const parsed=schema.safeParse(raw);
  if(!parsed.success)throw new Fault("CONFIG_INVALID","本地登记配置格式错误",{fields:parsed.error.issues.slice(0,8).map(e=>e.path.join("."))});
  const cfg=parsed.data;
  const seen=new Set<string>(),profiles=new Set<string>();
  for(const m of cfg.machines){
    ensure(m.vmId.toLowerCase()!=="_fleet","CONFIG_INVALID","_fleet 为管理入口保留");
    const keys=["id:"+m.vmId,"alias:"+m.alias.toLowerCase(),"uuid:"+m.uuid,"path:"+normalize(m.vmx)];
    for(const key of keys){ensure(!seen.has(key),"VM_AMBIGUOUS","登记中存在重复别名、路径或身份");seen.add(key);}
    ensure(m.vmx.toLowerCase().endsWith(".vmx"),"VM_INVALID","只接受本地 VMX 文件");
    if(m.profile){
      ensure(Object.hasOwn(cfg.profiles,m.profile)&&!profiles.has(m.profile),"PROFILE_CONFLICT","每台机器须使用独立登记的连接配置");
      const p=cfg.profiles[m.profile];
      const endpoint=p.kind==="ssh"?"ssh:"+p.alias?.toLowerCase():"bridge:"+p.host+":"+p.port;
      ensure(!seen.has(endpoint),"PROFILE_CONFLICT","不能将同一端点登记给多台虚拟机");
      seen.add(endpoint);profiles.add(m.profile);
    }
  }
  return cfg;
}
export function baseConfig():Config {
  const program=process.env["ProgramFiles(x86)"]??"C:\\Program Files (x86)";
  const paths=[path.join(program,"VMware","VMware Workstation","vmrun.exe"),"D:\\vmware\\vmrun.exe","C:\\Program Files\\VMware\\VMware Workstation\\vmrun.exe"];
  return {schemaVersion:1,vmrun:paths.find(p=>existsSync(p))??paths[0],profiles:{},machines:[]};
}
export function machineDigest(c:Config,m:Machine){
  return digest({vmrun:c.vmrun,vmcli:c.vmcli,m,profile:m.profile?c.profiles[m.profile]:null,
    fleet:m.vmId==="_fleet"||Object.values(m.grants).some(v=>v.includes("manage"))?c.fleet:undefined});
}
export class LocalConfig {
  readonly root:string;
  readonly file:string;
  constructor(dir=process.env.AGENT_VMWARE_HOME??path.join(process.env.LOCALAPPDATA??homedir(),"Agent_VMware")){
    ensure(absolute.safeParse(dir).success,"CONFIG_INVALID","状态库必须使用本地绝对路径");
    this.root=path.resolve(dir);
    mkdirSync(this.root,{recursive:true,mode:0o700});
    ensure(!lstatSync(this.root).isSymbolicLink() && normalize(realpathSync(this.root))===normalize(this.root),"CONFIG_INVALID","状态目录不能经符号链接或联接重定向");
    this.file=path.join(this.root,"machines.json");
  }
  load():Config {
    if(!existsSync(this.file))return validate(baseConfig());
    try {
      ensure(lstatSync(this.file).isFile()&&lstatSync(this.file).size<2*1024*1024,"CONFIG_INVALID","登记文件过大或为链接");
      return validate(JSON.parse(readFileSync(this.file,"utf8").replace(/^\uFEFF/,"")));
    }catch(e){if(e instanceof Fault)throw e;throw new Fault("CONFIG_INVALID","无法解析本地登记文件");}
  }
  replace(expected:Config,updated:Config) {
    const cfg=validate(updated), lock=this.file+".lock",tmp=this.file+"."+randomUUID()+".tmp";
    let fd:number;
    try {fd=openSync(lock,"wx",0o600);}catch{throw new Fault("CONFIG_BUSY","登记正在更新，若写入中断请先核对锁文件");}
    try {
      ensure(digest(this.load())===digest(expected),"CONFLICT","登记版本已更新");
      writeFileSync(tmp,JSON.stringify(cfg,null,2)+"\n",{flag:"wx",mode:0o600,flush:true});
      renameSync(tmp,this.file);
    }finally {closeSync(fd);rmSync(lock,{force:true});rmSync(tmp,{force:true});}
  }
}
