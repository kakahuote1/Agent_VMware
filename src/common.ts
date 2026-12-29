import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {TextDecoder} from "node:util";

export interface Context {
  deadline: number;
  signal?: AbortSignal;
  progress?: (done:number,total:number)=>void;
  beforeDispatch?: ()=>void | Promise<void>;
}
export class Fault extends Error {
  constructor(public code:string, message:string, public details:Record<string,any>={}) {
    super(message); this.name="Fault";
  }
}
export function ensure(value:unknown,code:string,message:string,details?:Record<string,any>):asserts value {
  if(!value) throw new Fault(code,message,details);
}
export function remaining(ctx: Context):number {
  ensure(!ctx.signal?.aborted,"CANCELLED","请求已取消");
  const ms=Math.floor(ctx.deadline-Date.now());
  ensure(ms>0 && ms<=2147483647,"TIMEOUT","本次调用的时间预算已耗尽");
  return ms;
}
export function canonical(v:any):string {
  if(Array.isArray(v)) return "["+v.map(canonical).join(",")+"]";
  if(v && typeof v==="object") return "{"+Object.keys(v).filter(k=>v[k]!==undefined).sort().map(k=>JSON.stringify(k)+":"+canonical(v[k])).join(",")+"}";
  return JSON.stringify(v);
}
export function digest(v:unknown) {return createHash("sha256").update(canonical(v)).digest("hex");}
export function failure(e:unknown) {
  return e instanceof Fault ? e : new Fault("INTERNAL","内部操作失败，未记录原始内容",{reason:(e as any)?.code??"UNKNOWN"});
}
export type BoundedOptions={maxBytes?:number;stdin?:string|Buffer;cwd?:string;env?:NodeJS.ProcessEnv;decodeVmrun?:boolean};
export type BoundedResult={code:number; stdout:string; stderr:string; stdoutBytes:number; stderrBytes:number; truncated:boolean};

function capture(limit:number,vmrun:boolean) {
  let bytes=0;
  const pieces:Buffer[]=[];
  return {
    push(chunk:Buffer) {
      if(bytes<limit) pieces.push(chunk.subarray(0,limit-bytes));
      bytes+=chunk.length;
    },
    finish(){
      const truncated=bytes>limit;
      const data=Buffer.concat(pieces);
      let text:string;
      try {text=new TextDecoder("utf-8",{fatal:true}).decode(data,{stream:truncated});}
      catch {text=new TextDecoder(vmrun?"gbk":"utf-8").decode(data,{stream:truncated});}
      return {bytes,text,truncated};
    }
  };
}
// No shell. Kill only our child. Termination of a transport never proves a remote rollback.
export async function execFileBounded(exe:string,argv:string[],ctx:Context,options:BoundedOptions={}):Promise<BoundedResult> {
  const ms=remaining(ctx);
  const limit=options.maxBytes??1024*1024;
  ensure(Number.isSafeInteger(limit)&&limit>=0&&limit<=32*1024*1024,"INVALID_LIMIT","输出上限不合法");
  return new Promise((resolve,reject)=>{
    const out=capture(limit,!!options.decodeVmrun), err=capture(limit,!!options.decodeVmrun);
    const env={...(options.env??process.env)};
    delete env.AGENT_VMWARE_REST_AUTH;
    const child=spawn(exe,argv,{shell:false,windowsHide:true,stdio:"pipe",cwd:options.cwd,env});
    let settled=false,writeError=false;
    const abort=()=>finish(new Fault("CANCELLED","已停止等待子进程"));
    const timer=setTimeout(()=>finish(new Fault("TIMEOUT","本地子进程超过时限")),ms);
    function finish(error?:Fault,code?:number|null) {
      if(settled) return;
      settled=true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort",abort);
      if(error){
        // Never start a replacement probe until the original one has exited.
        const live=child.pid&&child.exitCode===null&&child.signalCode===null;
        if(live){
          const stop=setTimeout(()=>reject(new Fault("CHILD_EXIT_UNVERIFIED","未能核实本地子进程已停止，禁止自动复查")),1000);
          child.once("exit",()=>{clearTimeout(stop);reject(error);});
          child.kill("SIGKILL");
        }
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        if(!live)reject(error);
        return;
      }
      const o=out.finish(),e=err.finish();
      if(writeError) return reject(new Fault("STDIN_FAILED","子进程输入未完整送达"));
      resolve({code:code??-1,stdout:o.text,stderr:e.text,stdoutBytes:o.bytes,stderrBytes:e.bytes,truncated:o.truncated||e.truncated});
    }
    child.on("error",(e:NodeJS.ErrnoException)=>finish(new Fault("PROCESS_ERROR","本地程序未能正常运行",{reason:e.code})));
    child.stdout.on("data",out.push).on("error",()=>finish(new Fault("OUTPUT_ERROR","无法读取标准输出")));
    child.stderr.on("data",err.push).on("error",()=>finish(new Fault("OUTPUT_ERROR","无法读取错误输出")));
    child.stdin.on("error",()=>{writeError=true;});
    child.once("close",code=>finish(undefined,code));
    ctx.signal?.addEventListener("abort",abort,{once:true});
    if(ctx.signal?.aborted) abort();
    else child.stdin.end(options.stdin);
  });
}
