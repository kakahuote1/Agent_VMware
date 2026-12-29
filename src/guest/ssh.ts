import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {isAbsolute,join,posix} from "node:path";
import {Fault,execFileBounded,type Context} from "../common.js";
import {Sftp} from "./sftp.js";
import {linuxDesktop,probeLinuxDesktop} from "./linux-desktop.js";
import {linuxJobs,closeLinuxJobs} from "./linux-jobs.js";
import {childEnvironment} from "./shared.js";
import {CHUNK,argv,bytes,check,digest,effect,id,integer,segments,sha,verifyResult,workspacePath,type Args,type Profile,type Request} from "./shared.js";

const capabilities=["command","files","file.stat","file.read","file.write","file.upload","file.download"];
const exe=process.platform==="win32"?join(process.env.SystemRoot??"C:\\Windows","System32","OpenSSH","ssh.exe"):"/usr/bin/ssh";
export function sshOptions(p:Profile) {
  if(typeof p.alias!=="string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(p.alias))
    throw new Fault("SSH_PROFILE","A registered SSH alias is required");
  const opts=["-T","-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","UpdateHostKeys=no",
    "-o","ConnectTimeout=10","-o","ConnectionAttempts=1","-o","ClearAllForwardings=yes",
    "-o","ForwardAgent=no","-o","ForwardX11=no","-o","PermitLocalCommand=no",
    "-o","ControlPath=none","-o","ControlMaster=no","-o","ServerAliveInterval=15","-o","ServerAliveCountMax=2"];
  for(const value of [p.sshConfig,p.knownHosts])if(value!==undefined &&
    (typeof value!=="string"||!isAbsolute(value)||/["\n\r\0%]/.test(value)))throw new Fault("SSH_PROFILE","Expected absolute SSH configuration path");
  if(p.sshConfig)opts.push("-F",p.sshConfig);
  if(p.knownHosts) opts.push("-o",'UserKnownHostsFile="'+p.knownHosts.replaceAll("\\","/")+'"',"-o","GlobalKnownHostsFile=none");
  return opts;
}
export function linuxPath(p:Profile,v:string,allowRoot=false){
  const root=p.workspace;
  if(typeof root!=="string" || !root.startsWith("/") || root==="/")throw new Fault("WORKSPACE_REQUIRED","Expected a dedicated absolute Linux directory");
  segments(root.slice(1));
  return posix.join(root,workspacePath(v,allowRoot).slice(11));
}

async function inspect(s:Sftp,ctx:Context,path:string){
  const parts=path.slice(1).split("/");let current="";
  for(const part of parts.slice(0,-1)){
    current+="/"+part;
    if(!(await s.stat(ctx,current))?.directory)throw new Fault("PATH_DENIED","Parent must be a real directory");
  }
  const a=await s.stat(ctx,path);
  if(a && (!a.regular && !a.directory || a.regular && a.size===undefined))
    throw new Fault("PATH_DENIED","Only regular files and directories are supported");
  return a;
}
async function hashRemote(s:Sftp,ctx:Context,path:string,size:number){
  return s.withHandle(ctx,path,"read",async h=>{
    const d=createHash("sha256");
    for(let n=0;n<size;n+=CHUNK) d.update(await s.readExact(ctx,h,n,Math.min(size-n,CHUNK)));
    if((await s.read(ctx,h,size,1)).length)throw new Fault("SOURCE_CHANGED","File grew while hashing");
    return d.digest("hex");
  });
}
async function readIdentity(s:Sftp,ctx:Context) {
  const read=(path:string)=>s.withHandle(ctx,path,"read",async h=>(await s.read(ctx,h,0,128)).toString("utf8").trim());
  const machine=await read("/etc/machine-id"),boot=await read("/proc/sys/kernel/random/boot_id");
  if(!/^[0-9a-f]{32}$/i.test(machine)||!/^[0-9a-f-]{36}$/i.test(boot))
    throw new Fault("GUEST_IDENTITY_UNAVAILABLE","Linux machine and boot identity required");
  return {machine,boot};
}
const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
export function commandLine(path:string,machine:string,boot:string,program:string,args:string[]){
  // Guard the distinct SSH exec channel against a guest switch or reboot.
  const guard='[ "$(cat /etc/machine-id)" = '+quote(machine)+' ] && [ "$(cat /proc/sys/kernel/random/boot_id)" = '+quote(boot)+' ]';
  const cd='cd -P '+quote(path)+' && [ "$(pwd -P)" = '+quote(path)+' ]';
  return "sh -c "+quote(guard+" || exit 253; "+cd+" || exit 252; exec \"$@\"")+" avm "+[program,...args].map(quote).join(" ");
}
export async function command(p:Profile,a:Args,ctx:Context,machine:string,boot:string,run=execFileBounded){
  const v=argv(a);
  if(v.program.startsWith("-"))throw new Fault("INVALID_ARGUMENT","Invalid command program");
  if(a.encoding!==undefined&&!["utf-8","utf8"].includes(a.encoding))throw new Fault("INVALID_ENCODING","Linux output requires UTF-8");
  const args=[...sshOptions(p),p.alias!,commandLine(linuxPath(p,v.cwd,true),machine,boot,v.program,v.args)];
  check(ctx);await ctx.beforeDispatch?.();check(ctx);
  let result;
  try {result=await run(exe,args,ctx,{maxBytes:v.maxBytes,env:childEnvironment()})}
  catch {throw effect()}
  if([255,253,-1].includes(result.code))throw effect();
  return verifyResult("command",{...result,exitCode:result.code,encoding:"utf-8"});
}

export function sshFiles(s:Sftp,p:Profile,ctx:Context,owner:string):Request {
  return async(op,a)=>{
    const path=linuxPath(p,a.path,op==="files"||op==="file.stat");
    const stat=await inspect(s,ctx,path);
    if(op==="files"){
      if(!stat?.directory) throw new Fault("NOT_DIRECTORY","Not a directory");
      return s.withHandle(ctx,path,"directory",async h=>{
        let skipped=0;const entries=[];
        for(;;){
          const page=await s.ls(ctx,h);
          if(!page)return {entries,nextCursor:null};
          for(const entry of page){
            if(/^\.avm-/i.test(entry.name))continue;
            if(skipped++<a.cursor)continue;
            if(entries.length===a.limit)return {entries,nextCursor:a.cursor+a.limit};
            entries.push(entry);
          }
        }
      });
    }
    if(op==="file.stat"){
      if(!stat)return {exists:false};
      if(stat.regular)integer(stat.size,0,p.maxTransferBytes??2**30);
      return {exists:true,size:stat.size,directory:stat.directory,
        sha256:stat.regular?await hashRemote(s,ctx,path,stat.size!):undefined};
    }
    if(stat?.directory)throw new Fault("NOT_FILE","Expected a regular file");
    if(op==="file.read"){
      if(!stat)throw new Fault("NOT_FOUND","File not found");
      const size=stat.size!,offset=integer(a.offset,0,size);
      const content=await s.withHandle(ctx,path,"read",h=>s.readExact(ctx,h,offset,Math.min(size-offset,integer(a.maxBytes,1,CHUNK))));
      return {base64:content.toString("base64"),offset,size,bytes:content.length,eof:offset+content.length===size};
    }
    // Only a staging name derived from this authorized target, owner and transfer may be reused.
    const stage=posix.join(posix.dirname(path),".avm-"+sha(JSON.stringify([owner,path,id(a.transferId)])));
    const prev=await s.stat(ctx,stage);
    if(prev&&(!prev.regular||prev.size===undefined||(prev.mode!&0o777)!==0o600))throw new Fault("STAGING_CONFLICT","Untrusted staging file");
    if(op==="file.pending")return {offset:prev?.size??0,sha256:prev?await hashRemote(s,ctx,stage,prev.size!):sha("")};
    if(op==="file.abort"){
      if(prev)await s.remove(ctx,stage);
      return {removed:!!prev};
    }
    if(op==="file.write"){
      if((prev?.size??0)!==a.offset)throw new Fault("OFFSET_MISMATCH","Staging offset changed");
      const chunk=bytes(a.base64);
      if(a.first)await s.checkSpace(ctx,posix.dirname(path),a.size-a.offset);
      await s.withHandle(ctx,stage,prev?"write":"new",async h=>{
        await s.write(ctx,h,a.offset,chunk);
        if(a.offset+chunk.length===a.size)await s.sync(ctx,h);
      });
      return {offset:a.offset,bytes:chunk.length,nextOffset:a.offset+chunk.length};
    }
    if(op!=="file.commit")throw new Fault("UNSUPPORTED","Unknown SFTP operation");
    if(!prev||prev.size!==a.size||await hashRemote(s,ctx,stage,a.size)!==digest(a.sha256))
      throw new Fault("CHECKSUM_MISMATCH","Staging verification failed");
    const target=await inspect(s,ctx,path);
    if(target&&!target.regular)throw new Fault("PATH_DENIED","Target is not a regular file");
    if(target&&a.overwrite!==true&&!a.expectedSha256)throw new Fault("FILE_EXISTS","Overwrite is not authorized");
    if(a.expectedSha256&&(!target||await hashRemote(s,ctx,path,target.size!)!==digest(a.expectedSha256)))
      throw new Fault("VERSION_CONFLICT","Unexpected target version");
    try {
      await s.atomicallyCommit(ctx,stage,path,!!target);
      const now=await s.stat(ctx,path);
      if(!now?.regular||now.size!==prev.size||(now.mode!&0o777)!==0o600)throw effect();
    } catch(e) {
      if(e instanceof Fault && e.code==="ATOMIC_REPLACE_UNAVAILABLE")throw e;
      throw effect();
    }
    return {size:a.size,bytes:a.size,sha256:a.sha256};
  };
}

type Lease={client:Sftp;busy:boolean;timer?:NodeJS.Timeout;handshakes:number;count:number};
const pool=new Map<string,Lease>();
function drop(key:string,entry:Lease){
  clearTimeout(entry.timer);entry.client.close();if(pool.get(key)===entry)pool.delete(key);
}
export function closeSSH(){
  closeLinuxJobs();
  for(const [key,v] of pool) drop(key,v);
}
export async function sshSession(p:Profile,op:string,a:Args,ctx:Context,files:(request:Request)=>Promise<Args>){
  const opts=sshOptions(p);
  const key=sha(JSON.stringify([id(a.sessionId),p.alias,opts,p.workspace]));
  let entry=pool.get(key);
  if(op==="disconnect"){
    if(entry)drop(key,entry);
    return linuxJobs("disconnect",a,ctx);
  }
  if((op==="job.cancel"&&!a.expectedIdentity)||op==="operation")throw new Fault("JOB_RECEIPT_UNAVAILABLE","Ordinary SSH cannot verify a remote job state");
  if(entry?.busy)throw new Fault("SESSION_BUSY","One SFTP operation at a time per session");
  const start=Date.now(),cold=!entry||entry.client.ended;
  check(ctx);
  if(cold){
    if(!entry&&pool.size>=8)throw new Fault("CONNECTION_LIMIT","Close an idle SSH session first");
    if(entry)drop(key,entry);
    const client=new Sftp(spawn(exe,[...opts,"-s",p.alias!,"sftp"],{windowsHide:true,stdio:"pipe",env:childEnvironment()}));
    entry={client,busy:false,handshakes:(entry?.handshakes??0)+1,count:entry?.count??0};
    pool.set(key,entry);
  }
  if(!entry)throw new Fault("SSH_UNAVAILABLE","Cannot acquire SSH connection");
  clearTimeout(entry.timer);entry.busy=true;
  const lease=entry;
  try {
    const s=lease.client;
    if(cold)await s.init(ctx);
    const {machine,boot}=await readIdentity(s,ctx);
    const identity=sha(JSON.stringify(["linux",p.alias,machine,boot]));
    const run=(program:string,argv:string[],context:Context,options?:{cwd?:string;maxBytes?:number})=>
      command(p,{program,argv,maxBytes:options?.maxBytes??65536,cwd:options?.cwd},context,machine,boot);
    if(a.expectedIdentity!==undefined&&a.expectedIdentity!==identity)throw new Fault("IDENTITY_CHANGED","Guest identity changed");
    if(op==="connect"){
      if(!(await inspect(s,ctx,linuxPath(p,"workspace:/",true)))?.directory)throw new Fault("WORKSPACE_REQUIRED","Workspace unavailable");
      const desktop=a.enableDesktop?await probeLinuxDesktop(ctx,run,p.xvfbPath):undefined;
      return {identity,binding:sha(JSON.stringify(["linux",machine])),desktop,
        capabilities:[...capabilities,...(desktop?.capabilities??[]),...(a.enableJobs?["job.start","job.status","job.cancel"]:[])],
        sessionId:a.sessionId,ready:true,protocol:"sftp-v3",maxChunkBytes:CHUNK,handshakeMs:Date.now()-start};
    }
    if(a.expectedIdentity!==identity)throw new Fault("IDENTITY_REQUIRED","Verified session required");
    const value=op==="command" ? await command(p,a,ctx,machine,boot) :
      op.startsWith("job.")?await linuxJobs(op,a,ctx,run):
      op.startsWith("gui")||op.startsWith("desktop.")?await linuxDesktop(op,a,ctx,run,p.xvfbPath):
      await files(sshFiles(s,p,ctx,identity));
    if(op==="command")lease.handshakes++;
    return {...value,transport:{reused:!cold,handshakes:lease.handshakes,requests:++lease.count,elapsedMs:Date.now()-start}};
  }catch(e){
    drop(key,lease);throw e;
  }finally{
    lease.busy=false;
    if(pool.get(key)===lease)lease.timer=setTimeout(()=>drop(key,lease),20_000).unref();
  }
}
