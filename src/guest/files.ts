import {randomUUID,createHash} from "node:crypto";
import {open,lstat,realpath,rename,unlink,link,statfs,type FileHandle} from "node:fs/promises";
import path from "node:path";
import {execFileBounded,Fault,type Context} from "../common.js";
import {childEnvironment} from "./shared.js";
import {bytes,check,CHUNK,digest,effect,id,integer,segments,sha,utf8,workspacePath,type Profile,type Request,type Args} from "./shared.js";

const incomplete=()=>new Fault("TRANSFER_INCOMPLETE","Length, offset or digest mismatch");
const denied=()=>new Fault("PATH_DENIED","Use an existing private directory under the registered host root");
const conflict=()=>new Fault("VERSION_CONFLICT","Target changed or overwrite not authorized");
const max=(p:Profile)=>integer(p.maxTransferBytes??(2**30),1,2**40);
const same=(a:string,b:string)=>path.relative(a,b)==="";
async function localInfo(file:string){
  const st=await lstat(file).catch(e=>{if(e.code!=="ENOENT")throw e});
  if(st && (!st.isFile()||st.isSymbolicLink()||st.nlink!==1))throw denied();
  return st;
}
export async function hostPath(p:Profile,name:unknown){
  if(typeof name!=="string"||!name||!path.isAbsolute(p.hostRoot)||/^[\\/]{2}/.test(name)||/^[\\/]{2}/.test(p.hostRoot))throw denied();
  const root=path.resolve(p.hostRoot);
  if(same(root,path.parse(root).root)||!same(root,await realpath(root))||(await lstat(root)).isSymbolicLink())throw denied();
  const absolute=path.isAbsolute(name);
  const raw=absolute?name.slice(path.parse(name).root.length):name;
  for(const s of segments(raw.replaceAll("\\","/"))){
    if(/[<>*?"|]|[. ]$/.test(s)||/^(con|nul|prn|aux|(?:com|lpt)[0-9])(\.|$)/i.test(s))throw denied();
  }
  const result=path.resolve(root,name);
  const rel=path.relative(root,result);
  if(!rel||rel===".."||rel.startsWith(".."+path.sep)||path.isAbsolute(rel))throw denied();
  let current=root;
  for(const part of rel.split(path.sep).slice(0,-1)){
    current=path.join(current,part);
    const d=await lstat(current);
    if(!d.isDirectory()||d.isSymbolicLink())throw denied();
  }
  if(!same(path.dirname(result),await realpath(path.dirname(result))))throw denied();
  await localInfo(result);
  return result;
}

async function safeOpen(file:string,flags:"r"|"wx+"|"r+"){
  const prior=await localInfo(file);
  const h=await open(file,flags,0o600);
  try{
    const current=await localInfo(file),st=await h.stat();
    if(!current || !same(await realpath(file),file) || current.ino!==st.ino || current.dev!==st.dev ||
       (prior&&(prior.dev!==st.dev || prior.ino!==st.ino)))throw denied();
    return h;
  }catch(e){await h.close();throw e}
}
async function readBlock(h:FileHandle,offset:number,n:number){
  const b=Buffer.allocUnsafe(n);
  if(n&&(await h.read(b,0,n,offset)).bytesRead!==n)throw incomplete();
  return b;
}
async function localDigest(ctx:Context,h:FileHandle,size:number){
  const hash=createHash("sha256");
  for(let at=0;at<size;at+=CHUNK){
    check(ctx);hash.update(await readBlock(h,at,Math.min(CHUNK,size-at)));
  }
  return hash.digest("hex");
}
function validateTarget(a:Args,exists:boolean,actual?:string){
  if(a.overwrite!==undefined&&typeof a.overwrite!=="boolean")throw new Fault("INVALID_ARGUMENT","overwrite must be boolean");
  if(a.expectedSha256!==undefined){
    if(digest(a.expectedSha256)!==actual || !exists)throw conflict();
  }else if(exists&&a.overwrite!==true)throw conflict();
}
async function authorizeTarget(ctx:Context,a:Args,target:string){
  const st=await localInfo(target);
  let actual:string|undefined;
  if(st&&a.expectedSha256!==undefined){
    const h=await safeOpen(target,"r");
    try{actual=await localDigest(ctx,h,st.size)}finally{await h.close()}
  }
  validateTarget(a,!!st,actual);
  return st;
}
function inline(a:Args){
  if((a.text===undefined)===(a.base64===undefined))throw new Fault("INVALID_CONTENT","Supply exactly one of text and base64");
  if(a.base64!==undefined)return bytes(a.base64);
  if(typeof a.text!=="string"||Buffer.byteLength(a.text)>CHUNK||/[\ud800-\udfff]/u.test(a.text))
    throw new Fault("INVALID_CONTENT","Invalid or oversized UTF-8 text");
  return Buffer.from(a.text);
}
function verifiedChunk(v:Args,at:number,n:number,total?:number){
  const data=bytes(v.base64,n);
  const size=integer(v.size,0,Number.MAX_SAFE_INTEGER);
  if((total!==undefined&&size!==total)||at!==v.offset||data.length!==v.bytes||
    data.length!==Math.min(n,size-at)||v.eof!==(at+data.length===size))throw incomplete();
  return data;
}
async function upload(p:Profile,ctx:Context,req:Request,a:Args,remote:string,h?:FileHandle){
  const src=h?undefined:inline(a);
  const st=await h?.stat();
  const size=integer(st?.size??src!.length,0,max(p));
  const transferId=id(a.transferId??randomUUID());
  const target=await req("file.stat",{path:remote});
  if(typeof target.exists!=="boolean"||target.directory)throw conflict();
  validateTarget(a,target.exists,target.exists?digest(target.sha256):undefined);
  const ref={transferId,path:remote};
  const pending=a.transferId!==undefined?await req("file.pending",ref):{offset:0,sha256:sha("")};
  const resume=integer(pending.offset,0,size);
  const d=createHash("sha256");
  async function block(from:number,n:number){return h?readBlock(h,from,n):src!.subarray(from,from+n)}
  for(let n=0;n<resume;n+=CHUNK){check(ctx);d.update(await block(n,Math.min(CHUNK,resume-n)))}
  if(d.copy().digest("hex")!==digest(pending.sha256))throw new Fault("SOURCE_CHANGED","Staged prefix differs from source");
  check(ctx);await ctx.beforeDispatch?.();check(ctx);
  let committing=false;
  try {
    for(let at=resume; at<size || (size===0 && at===0); at+=CHUNK){
      check(ctx);
      const chunk=await block(at,Math.min(CHUNK,size-at));d.update(chunk);
      const result=await req("file.write",{...ref,offset:at,size,first:at===resume,base64:chunk.toString("base64")});
      if(result.offset!==at||result.bytes!==chunk.length||result.nextOffset!==at+chunk.length)throw incomplete();
      ctx.progress?.(at+chunk.length,size);
    }
    if(h&&st){
      const end=await h.stat();
      if(end.size!==size||end.mtimeMs!==st.mtimeMs||end.ctimeMs!==st.ctimeMs)throw new Fault("SOURCE_CHANGED","Host source changed");
    }
    check(ctx);
    const checksum=d.digest("hex");
    committing=true;
    const receipt=await req("file.commit",{...ref,size,sha256:checksum,overwrite:a.overwrite===true,expectedSha256:a.expectedSha256});
    if(receipt.bytes!==size||receipt.size!==size||typeof receipt.sha256!=="string"||receipt.sha256.toLowerCase()!==checksum)throw effect();
    return {transferId,bytes:size,size,sha256:checksum,resumedBytes:resume,verified:true};
  }catch(e){
    if(!committing&&(a.transferId===undefined||a.autoGeneratedTransferId)){
      try{check(ctx);await req("file.abort",ref)}
      catch{if(e instanceof Fault)Object.assign(e.details,{cleanupPending:true,transferId})}
    }
    if(e instanceof Fault&&a.transferId!==undefined)e.details.transferId=transferId;
    throw e;
  }
}
async function createNew(ctx:Context,stage:string,target:string){
  try {
    await link(stage,target);
    return true;
  }catch(e){
    const code=(e as NodeJS.ErrnoException).code;
    if(code==="EEXIST")throw conflict();
    if(process.platform!=="win32" || !["EPERM","ENOTSUP","EINVAL","EACCES"].includes(code??""))throw e;
  }
  // Some Windows policies disallow hard links. File.Move uses a same-volume
  // rename without replacement. Paths are data, never part of the script.
  const windows=process.env.SystemRoot??"C:\\Windows";
  const powershell=path.join(windows,"System32","WindowsPowerShell","v1.0","powershell.exe");
  try{
    const r=await execFileBounded(powershell,["-NoLogo","-NonInteractive","-NoProfile","-Command",
      "try { [System.IO.File]::Move($env:AVM_STAGE,$env:AVM_DEST) } catch { exit 3 }"],ctx,
      {maxBytes:1024,env:{...childEnvironment(),AVM_STAGE:stage,AVM_DEST:target}});
    if(r.code===0)return false;
  }catch{throw effect()}
  if(await localInfo(target))throw conflict();
  throw new Fault("ATOMIC_CREATE_UNAVAILABLE","Cannot publish a file without replacing an existing item");
}
async function download(p:Profile,ctx:Context,req:Request,a:Args,remote:string){
  const target=await hostPath(p,a.hostPath);
  const prior=await authorizeTarget(ctx,a,target);
  const transferId=id(a.transferId??randomUUID());
  const info=await req("file.stat",{path:remote});
  if(info.exists!==true||info.directory!==false)throw new Fault("NOT_FILE","Source is not a file");
  const size=integer(info.size,0,max(p)),expected=digest(info.sha256);
  const dir=path.dirname(target);
  const token=sha(JSON.stringify([a.sessionId,transferId,remote,target,size,expected]));
  const stage=path.join(dir,".avm-"+token+".part");
  const staged=await localInfo(stage);
  if(staged&&a.transferId===undefined)throw conflict();
  const start=integer(staged?.size??0,0,size);
  const space=await statfs(dir);
  if(space.bavail*space.bsize<size-start)throw new Fault("INSUFFICIENT_SPACE","Not enough space to stage the download");
  check(ctx);await ctx.beforeDispatch?.();check(ctx);
  let published=false,created=false;
  try {
    const h=await safeOpen(stage,staged?"r+":"wx+");created=true;
    let verified;
    try {
      for(let at=start;at<size;at+=CHUNK){
        check(ctx);
        const n=Math.min(size-at,CHUNK);
        const b=verifiedChunk(await req("file.read",{path:remote,offset:at,maxBytes:n}),at,n,size);
        if((await h.write(b,0,n,at)).bytesWritten!==n)throw incomplete();
        ctx.progress?.(at+n,size);
      }
      await h.sync();
      verified=await h.stat();
      if(verified.size!==size||await localDigest(ctx,h,size)!==expected)throw incomplete();
    }finally{await h.close()}
    const checked=await hostPath(p,a.hostPath);
    if(!same(target,checked))throw denied();
    const current=await authorizeTarget(ctx,a,target);
    if(current?.ino!==prior?.ino||current?.mtimeMs!==prior?.mtimeMs||current?.size!==prior?.size)throw conflict();
    const valid=await localInfo(stage);
    if(!valid||valid.size!==size||valid.ino!==verified.ino||valid.dev!==verified.dev)throw incomplete();
    check(ctx);
    let linked=false;
    if(prior)await rename(stage,target);
    else linked=await createNew(ctx,stage,target);
    published=true;
    let cleanupPending=false;
    if(linked)await unlink(stage).catch(()=>{cleanupPending=true});
    const now=await lstat(target);
    if(now.size!==size||now.ino!==valid.ino||!now.isFile())throw effect();
    return {transferId,bytes:size,size,sha256:expected,resumedBytes:start,verified:true,cleanupPending};
  }catch(e){
    if(published)throw effect();
    if(created&&(a.transferId===undefined||a.autoGeneratedTransferId))await unlink(stage).catch(()=>{if(e instanceof Fault)e.details.cleanupPending=true});
    if(e instanceof Fault&&a.transferId!==undefined)e.details.transferId=transferId;
    throw e;
  }
}

export async function fileCall(p:Profile,op:string,a:Args,ctx:Context,req:Request) {
  check(ctx);
  const remote=workspacePath(op==="files"?a.path??"workspace:/":a.path,op==="files"||op==="file.stat");
  switch(op){
    case "files":{
      const cursor=integer(a.offset??a.cursor??0,0,2**31-1),limit=integer(a.limit??64,1,256);
      const r=await req(op,{path:remote,cursor,limit});
      if(!Array.isArray(r.entries)||r.entries.length>limit||r.nextCursor!==null&&r.nextCursor!==cursor+r.entries.length)
        throw new Fault("PROTOCOL_MISMATCH","Invalid directory page");
      return r;
    }
    case "file.stat":return req(op,{path:remote});
    case "file.read":{
      const offset=integer(a.offset??0,0,Number.MAX_SAFE_INTEGER),n=integer(a.maxBytes??65536,1,CHUNK);
      if(!["base64","utf8","utf-8"].includes(a.encoding??"utf8"))throw new Fault("INVALID_ENCODING","Choose utf8 or base64");
      const r=await req(op,{path:remote,offset,maxBytes:n});
      const b=verifiedChunk(r,offset,n);
      const v=a.encoding==="base64"?{text:undefined,count:b.length}:utf8(b,!r.eof);
      const nextOffset=offset+v.count;
      return {offset,size:r.size,bytes:v.count,nextOffset,eof:nextOffset===r.size,truncated:nextOffset<r.size,
        ...(v.text===undefined?{base64:r.base64,encoding:"base64"}:{text:v.text,encoding:"utf8"})};
    }
    case "file.write":return upload(p,ctx,req,a,remote);
    case "file.upload":{
      const h=await safeOpen(await hostPath(p,a.hostPath),"r");
      try{return await upload(p,ctx,req,a,remote,h)}finally{await h.close()}
    }
    case "file.download":return download(p,ctx,req,a,remote);
    default:throw new Fault("UNSUPPORTED","Unknown file operation");
  }
}
