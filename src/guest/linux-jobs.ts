import {randomBytes} from "node:crypto";
import {Fault,type Context} from "../common.js";
import {argv,check,digest,effect,id,integer,type Args} from "./shared.js";

type Run=(program:string,args:string[],ctx:Context,options:{cwd:string;maxBytes:number})=>Promise<Args>;
type Job={
  session:string;identity:string;token:string;controller:AbortController;receipt:Args;
  done:Promise<void>;finished?:number;cancelling?:boolean;expiry?:NodeJS.Timeout;
};
const jobs=new Map<string,Job>();
const ttl=600000;
const timeoutMs=1800000;

// No caller data is evaluated as shell text. setsid runs in a non-job-control background
// process. Verify the *current* group and session inside it before ever signalling group 0.
// The user process, deadline and cancellation watcher all belong to that private group.
const worker=String.raw`
own_group() {
  read -r pid name state parent group sid rest <"/proc/$$/stat" || return 1
  [ "$pid" = "$$" ] && [ "$group" = "$$" ] && [ "$sid" = "$$" ]
}
own_group || exit 125
dir=$1
seconds=$2
shift 2
finish() {
  if mkdir "$dir/end" 2>/dev/null; then
    printf '%s %s\n' "$1" "$2" >"$dir/result"
  else
    sleep 1
  fi
  kill -KILL 0
  exit 125
}
( sleep "$seconds" && finish timed_out - || finish unknown - ) &
(
  while [ ! -d "$dir/cancel" ]; do sleep 1 || finish unknown -; done
  finish cancelled -
) &
( exec "$@" ) </dev/null &
child=$!
wait "$child"
finish exited "$?"
`;

// The outer process is outside the job's group. It must reap its leader before publishing
// the receipt. Use both streams so a single truncated stream does not lose the terminal state.
const wrapper=String.raw`
set +m
umask 077
PATH=/usr/bin:/bin
export PATH
token=$1
dir=/tmp/.avm-job-$token
seconds=$2
script=$3
shift 3
command -v setsid >/dev/null 2>&1 || exit 125
mkdir "$dir" || exit 125
cleanup() {
  rm -f "$dir/result"
  rmdir "$dir/end" "$dir/cancel" 2>/dev/null
  rmdir "$dir"
}
trap cleanup EXIT
trap 'interrupted=1; mkdir "$dir/cancel" 2>/dev/null' HUP TERM INT
setsid /bin/sh -c "$script" avm-worker "$dir" "$seconds" "$@" </dev/null &
leader=$!
while :; do
  interrupted=0
  wait "$leader" 2>/dev/null
  status=$?
  [ "$status" = 137 ] && break
  [ "$interrupted" = 1 ] || exit 126
done
read -r state code <"$dir/result" || exit 126
trap - EXIT
cleanup || exit 126
printf '\nAVM_JOB %s %s %s\n' "$token" "$state" "$code"
printf '\nAVM_JOB %s %s %s\n' "$token" "$state" "$code" >&2
`;

// A caller never supplies a PID or path. A late cancellation cannot target a subsequent job.
const cancel=String.raw`
PATH=/usr/bin:/bin
export PATH
dir=/tmp/.avm-job-$1
i=0
while [ ! -d "$dir" ] && [ "$i" -lt 2 ]; do i=$((i+1)); sleep 1; done
if [ ! -d "$dir" ]; then printf 'absent'; exit 0; fi
cd -P "$dir" && [ "$(pwd -P)" = "$dir" ] || exit 126
mkdir cancel 2>/dev/null || [ -d cancel ] || exit 126
printf 'requested'
`;

function terminal(raw:Args,token:string,limit:number){
  if(raw.exitCode!==0||raw.timedOut||typeof raw.stdout!=="string"||typeof raw.stderr!=="string")throw effect();
  const pattern=new RegExp("\\nAVM_JOB "+token+" (exited|cancelled|timed_out) (-|[0-9]{1,3})\\n$");
  const streams=["stdout","stderr"] as const;
  const rows=streams.map(name=>{
    const s=raw[name] as string;
    const size=raw[name+"Bytes"]??Buffer.byteLength(s);
    if(!Number.isSafeInteger(size)||size<0)throw effect();
    const match=size<=65536?s.match(pattern):null;
    return {name,s,size,match};
  });
  const receipt=rows.find(r=>r.match)?.match;
  if(!receipt||rows.some(r=>r.match&&r.match[0]!==receipt[0]))throw effect();
  const exited=receipt[1]==="exited";
  const code=exited?Number(receipt[2]):null;
  if(exited?(code===null||!Number.isInteger(code)||code>255):receipt[2]!=="-")throw effect();
  const result:Args={state:exited?(code===0?"completed":"failed"):receipt[1],exitCode:code,
    truncated:!!raw.truncated,encoding:"utf-8",verified:true};
  for(const {name,s,size,match} of rows){
    const text=match?s.slice(0,match.index):s;
    const total=size-Buffer.byteLength(receipt[0]);
    if(total<0)throw effect();
    const data=Buffer.from(text);
    const end=Math.min(total,limit);
    result[name]=new TextDecoder().decode(data.subarray(0,end),{stream:data.length>end});
    result[name+"Bytes"]=total;
    if(total>limit)result.truncated=true;
  }
  return result;
}

function purge(){
  for(const [key,job] of jobs)if(job.finished&&job.finished+ttl<=Date.now()){
    clearTimeout(job.expiry);jobs.delete(key);
  }
}
function snapshot(job:Job){return {...job.receipt};}
function stop(session?:string){
  const pending:Promise<void>[]=[];
  for(const [key,job] of jobs){
    if(session!==undefined&&job.session!==session)continue;
    clearTimeout(job.expiry);
    jobs.delete(key);
    if(!job.finished){
      job.controller.abort();
      pending.push(job.done);
    }
  }
  return pending;
}
export function closeLinuxJobs(){stop();}
async function settle(tasks:Promise<void>[],ms:number){
  if(!tasks.length)return true;
  let timer:NodeJS.Timeout|undefined;
  try{
    return await Promise.race([Promise.all(tasks).then(()=>true),new Promise<false>(resolve=>{
      timer=setTimeout(()=>resolve(false),ms);
    })]);
  }finally{clearTimeout(timer);}
}

async function start(a:Args,session:string,identity:string,ctx:Context,run:Run){
  const jobId=id(a.operationId),v=argv(a);
  if(v.program.startsWith("-")||(a.encoding!==undefined&&!["utf-8","utf8"].includes(a.encoding)))
    throw new Fault("INVALID_ARGUMENT","Linux jobs require a program and UTF-8 output");
  const seconds=Math.ceil(integer(a.durationMs??60000,1000,timeoutMs)/1000);
  if(jobs.has(jobId))throw new Fault("REPLAY_BLOCKED","A job with this operation ID already exists");
  if(jobs.size>=64||[...jobs.values()].filter(j=>!j.finished).length>=8)
    throw new Fault("JOB_LIMIT","Too many active or retained SSH jobs");
  const token=randomBytes(16).toString("hex");
  const args=["-c",wrapper,"avm-job",token,String(seconds),worker,v.program,...v.args];
  argv({program:"/bin/sh",argv:args});
  const controller=new AbortController();
  const job:Job={session,identity,token,controller,receipt:{jobId,state:"submitted",verified:false,durationMs:seconds*1000},
    done:Promise.resolve()};
  jobs.set(jobId,job);
  let sent=false;
  const abort=()=>controller.abort();
  ctx.signal?.addEventListener("abort",abort,{once:true});
  return new Promise<Args>((resolve,reject)=>{
    const inner:Context={deadline:Date.now()+seconds*1000+15000,signal:controller.signal,beforeDispatch:async()=>{
      check(ctx);check(inner);
      await ctx.beforeDispatch?.();
      check(ctx);check(inner);
      sent=true;
      ctx.signal?.removeEventListener("abort",abort);
      resolve(snapshot(job));
    }};
    job.done=Promise.resolve().then(()=>run("/bin/sh",args,inner,{cwd:v.cwd,maxBytes:65536})).then(raw=>{
      if(!sent)throw new Fault("DISPATCH_GUARD_MISSING","Job transport did not dispatch");
      Object.assign(job.receipt,terminal(raw,token,v.maxBytes));
    }).catch(e=>{
      if(sent)Object.assign(job.receipt,{state:"unknown",verified:false,effect:"unknown",retryable:false});
      else {
        if(jobs.get(jobId)===job)jobs.delete(jobId);
        reject(e);
      }
    }).finally(()=>{
      ctx.signal?.removeEventListener("abort",abort);
      job.finished=Date.now();
      if(jobs.get(jobId)===job)job.expiry=setTimeout(purge,ttl+1).unref();
    });
  });
}

export async function linuxJobs(op:string,a:Args,ctx:Context,run?:Run):Promise<Args>{
  const session=id(a.sessionId);
  if(op==="disconnect"){
    const tasks=stop(session);
    const stopped=await settle(tasks,Math.max(1,Math.min(1500,ctx.deadline-Date.now())));
    return {disconnected:true,unknownJobs:tasks.length,localWaitersStopped:stopped};
  }
  check(ctx);purge();
  const identity=digest(a.expectedIdentity);
  if(op==="job.status"||op==="job.cancel"){
    const job=jobs.get(id(a.targetOperationId));
    if(!job||job.session!==session||job.identity!==identity)throw new Fault("JOB_RECEIPT_UNAVAILABLE","No job in this session");
    if(op==="job.status")return snapshot(job);
    if(job.finished){
      if(!job.receipt.verified)throw new Fault("JOB_STATE_UNKNOWN","Cannot confirm guest exit",{retryable:false});
      return {...snapshot(job),unchanged:true,cancelled:job.receipt.state==="cancelled"};
    }
    if(!run)throw new Fault("CHANNEL_REQUIRED","SSH job channel required");
    if(job.cancelling)throw new Fault("REPLAY_BLOCKED","Cancellation already requested");
    job.cancelling=true;
    let sent=false;
    const inner={...ctx,beforeDispatch:async()=>{await ctx.beforeDispatch?.();sent=true;}};
    try {
      const result=await run("/bin/sh",["-c",cancel,"avm-cancel",job.token],inner,{cwd:"workspace:/",maxBytes:256});
      if(!sent)throw new Fault("DISPATCH_GUARD_MISSING","Cancellation was not dispatched");
      if(result.exitCode!==0||result.truncated||!["requested","absent"].includes(result.stdout))throw effect();
      if(!await settle([job.done],Math.min(check(ctx),3000))||!job.receipt.verified)throw effect();
      return {...snapshot(job),cancelled:job.receipt.state==="cancelled"};
    }catch(e){
      if(sent)throw effect();
      job.cancelling=false;
      throw e;
    }
  }
  if(op!=="job.start"||!run)throw new Fault("UNSUPPORTED","Unsupported Linux job operation");
  return start(a,session,identity,ctx,run);
}

