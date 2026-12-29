/** SFTP v3 framing over the platform OpenSSH client. No custom SSH authentication. */
import type {ChildProcessWithoutNullStreams} from "node:child_process";
import {Fault,type Context} from "../common.js";
import {check} from "./shared.js";

const bad = () => new Fault("SFTP_PROTOCOL","Invalid SFTP response");
const u32 = (n:number) => {const b=Buffer.alloc(4); b.writeUInt32BE(n); return b};
const u64 = (n:number) => {const b=Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b};
const str = (s:Buffer|string) => {
  const b=typeof s==="string"?Buffer.from(s):s; return Buffer.concat([u32(b.length),b]);
};

class Reader {
  constructor(private data:Buffer){}
  get left(){return this.data.length}
  take(n:number){
    if(n>this.left) throw bad();
    const b=this.data.subarray(0,n); this.data=this.data.subarray(n); return b;
  }
  number(){return this.take(4).readUInt32BE()}
  field(){return this.take(this.number())}
  text(){return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(this.field())}
  attrs(){
    const flags=this.number();
    if((flags&0x7ffffff0)!==0) throw bad();
    const size=flags&1?Number(this.take(8).readBigUInt64BE()):undefined;
    if(size!==undefined && !Number.isSafeInteger(size)) throw bad();
    if(flags&2) this.take(8);
    const mode=flags&4?this.number():undefined;
    if(flags&8) this.take(8);
    if(flags&0x80000000){
      const count=this.number(); if(count>512) throw bad();
      for(let i=0;i<count;i++){this.field();this.field()}
    }
    return {size, mode, directory:mode!==undefined && (mode&0xf000)===0x4000,
      regular:mode!==undefined && (mode&0xf000)===0x8000};
  }
}
type Pending={resolve:(value:Buffer)=>void;reject:(error:Error)=>void};
type Attrs=ReturnType<Reader["attrs"]>;
const closed=()=>new Fault("SSH_DISCONNECTED","SSH transport ended before acknowledgement");
export const BLOCK=32*1024;

export class Sftp {
  private next=0;
  private residue=Buffer.alloc(0);
  private waiting=new Map<number,Pending>();
  private extensions=new Map<string,string>();
  private error?:Error;
  private reason="";
  get ended(){return !!this.error}
  constructor(private child:ChildProcessWithoutNullStreams) {
    child.stdout.on("data",(chunk:Buffer)=>{
      if(this.ended) return;
      this.residue=Buffer.concat([this.residue,chunk]);
      while(this.residue.length>=4){
        const n=this.residue.readUInt32BE();
        if(n<5||n>1024*1024){this.close(bad());return}
        if(this.residue.length<4+n) return;
        const packet=this.residue.subarray(4,4+n);
        this.residue=this.residue.subarray(4+n);
        const key=packet[0]===2?0:packet.readUInt32BE(1);
        const p=this.waiting.get(key);
        if(!p){this.close(bad());return}
        p.resolve(packet);
      }
    });
    child.stderr.on("data",(chunk:Buffer)=>{if(this.reason.length<4096)this.reason+=chunk.subarray(0,4096).toString()});
    for(const stream of [child.stdout,child.stderr,child.stdin]) stream.on("error",()=>this.close());
    child.on("error",()=>this.close(new Fault("SSH_UNAVAILABLE","Cannot start system OpenSSH")));
    child.on("close",()=>{
      if(/host key verification failed|identification has changed|host key is known/i.test(this.reason))
        this.close(new Fault("IDENTITY_CHANGED","Host identity is unknown or changed"));
      else if(/permission denied|authentication failed/i.test(this.reason))
        this.close(new Fault("SSH_AUTH_FAILED","Noninteractive SSH authentication failed"));
      else if(/subsystem request failed/i.test(this.reason))
        this.close(new Fault("SFTP_UNAVAILABLE","SFTP subsystem unavailable"));
      else this.close();
    });
  }
  close(error:Error=closed()){
    if(this.error)return;
    this.error=error;
    for(const p of [...this.waiting.values()])p.reject(error);
    this.child.stdin.destroy();
    if(this.child.exitCode===null && !this.child.killed)this.child.kill();
  }
  private async packet(ctx:Context,type:number,...args:Buffer[]){
    if(this.error)throw this.error;
    const ms=check(ctx);
    const key=type===1?0:++this.next;
    const data=Buffer.concat([Buffer.from([type]),u32(type===1?3:key),...args]);
    if(data.length>1024*1024||this.waiting.size>=16)throw bad();
    const b=await new Promise<Buffer>((resolve,reject)=>{
      const cancel=()=>this.close(new Fault("CANCELLED","SFTP cancelled"));
      const timer=setTimeout(()=>this.close(new Fault("TIMEOUT","SFTP timeout")),ms);
      const done=()=>{
        this.waiting.delete(key);clearTimeout(timer);ctx.signal?.removeEventListener("abort",cancel);
      };
      this.waiting.set(key,{resolve:v=>{done(); resolve(v)},reject:e=>{done();reject(e)}});
      ctx.signal?.addEventListener("abort",cancel,{once:true});
      try { this.child.stdin.write(Buffer.concat([u32(data.length),data]),e=>{if(e)this.close()}); }
      catch { this.close(); }
    });
    return {type:b[0],id:b.readUInt32BE(1),r:new Reader(b.subarray(5))};
  }
  async init(ctx:Context){
    const {type,id,r}=await this.packet(ctx,1);
    if(type!==2||id!==3)throw bad();
    while(r.left){if(this.extensions.size>256)throw bad();this.extensions.set(r.text(),r.text())}
  }
  private async expect(ctx:Context,type:number,result:number,...args:Buffer[]){
    const p=await this.packet(ctx,type,...args);
    if(p.type===101){
      const n=p.r.number();
      if(!n&&result===101)return p.r;
      if(!n)throw bad();
      const error=["INVALID","EOF","NOT_FOUND","PERMISSION_DENIED","SFTP_FAILED","SFTP_PROTOCOL","SSH_DISCONNECTED","SSH_DISCONNECTED","SFTP_UNSUPPORTED"][n]??"SFTP_FAILED";
      throw new Fault(error,"SFTP request rejected",{sftpStatus:n});
    }
    if(p.type!==result)throw bad();
    return p.r;
  }
  async stat(ctx:Context,path:string):Promise<Attrs|undefined>{
    try{return (await this.expect(ctx,7,105,str(path))).attrs()}
    catch(e){if(e instanceof Fault&&e.code==="NOT_FOUND")return;throw e}
  }
  async open(ctx:Context,path:string,access:"read"|"new"|"write"|"directory"){
    const r=access==="directory"?await this.expect(ctx,11,102,str(path)):
      await this.expect(ctx,3,102,str(path),u32(access==="read"?1:access==="new"?0x2a:2),u32(4),u32(0o600));
    const h=r.field(); if(h.length>256)throw bad(); return h;
  }
  async withHandle<T>(ctx:Context,path:string,access:Parameters<Sftp["open"]>[2],fn:(h:Buffer)=>Promise<T>){
    const handle=await this.open(ctx,path,access);
    try{return await fn(handle)}finally{if(!this.ended)await this.expect(ctx,4,101,str(handle))}
  }
  async read(ctx:Context,h:Buffer,offset:number,count:number):Promise<Buffer>{
    try{
      const r=await this.expect(ctx,5,103,str(h),u64(offset),u32(count));
      const b=r.field();
      if(!b.length||b.length>count)throw bad();
      return b;
    }catch(e){if(e instanceof Fault&&e.code==="EOF")return Buffer.alloc(0);throw e}
  }
  async readExact(ctx:Context,h:Buffer,offset:number,count:number){
    const parts:Promise<Buffer>[]=[];
    for(let n=0;n<count;n+=BLOCK){
      const start=offset+n, length=Math.min(count-n,BLOCK);
      parts.push((async()=>{
        let data=await this.read(ctx,h,start,length);
        while(data.length<length){
          if(!data.length)throw new Fault("READ_INCOMPLETE","Remote file shorter than declared");
          const next=await this.read(ctx,h,start+data.length,length-data.length);
          if(!next.length)throw new Fault("READ_INCOMPLETE","Remote file changed while reading");
          data=Buffer.concat([data,next]);
        }
        return data;
      })());
    }
    return Buffer.concat(await Promise.all(parts));
  }
  async write(ctx:Context,h:Buffer,offset:number,data:Buffer){
    const parts:Promise<Reader>[]=[];
    for(let n=0;n<data.length;n+=BLOCK)
      parts.push(this.expect(ctx,6,101,str(h),u64(offset+n),str(data.subarray(n,n+BLOCK))));
    await Promise.all(parts);
  }
  async sync(ctx:Context,h:Buffer){
    if(this.extensions.has("fsync@openssh.com"))await this.expect(ctx,200,101,str("fsync@openssh.com"),str(h));
  }
  async checkSpace(ctx:Context,directory:string,remaining:number){
    if(this.extensions.get("statvfs@openssh.com")!=="2")return;
    const r=await this.expect(ctx,200,201,str("statvfs@openssh.com"),str(directory));
    const blockSize=r.take(8).readBigUInt64BE();
    const fragmentSize=r.take(8).readBigUInt64BE();
    r.take(16); // f_blocks and f_bfree include reserved space.
    const available=r.take(8).readBigUInt64BE();
    if(available*(fragmentSize||blockSize)<BigInt(remaining))
      throw new Fault("INSUFFICIENT_SPACE","Insufficient unreserved SFTP workspace capacity");
  }
  async ls(ctx:Context,h:Buffer){
    try{
      const r=await this.expect(ctx,12,104,str(h)), count=r.number();
      if(!count||count>8192)throw bad();
      const rows=[];
      for(let i=0;i<count;i++){
        const name=r.text();r.field();
        const a=r.attrs();
        if(name!=="." && name!==".." && (a.regular||a.directory))
          rows.push({name,directory:a.directory,size:a.size});
      }
      return rows;
    }catch(e){if(e instanceof Fault&&e.code==="EOF")return null;throw e}
  }
  async atomicallyCommit(ctx:Context,tmp:string,target:string,replace:boolean){
    if(!replace){await this.expect(ctx,18,101,str(tmp),str(target));return}
    if(this.extensions.get("posix-rename@openssh.com")!=="1")throw new Fault("ATOMIC_REPLACE_UNAVAILABLE","Server lacks atomic rename");
    await this.expect(ctx,200,101,str("posix-rename@openssh.com"),str(tmp),str(target));
  }
  async remove(ctx:Context,path:string){await this.expect(ctx,13,101,str(path))}
}
