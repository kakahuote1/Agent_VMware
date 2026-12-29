import {connect} from "node:tls";
import {get} from "node:http";
import {isIPv4} from "node:net";
import {readFile} from "node:fs/promises";
import {isAbsolute} from "node:path";
import {randomUUID} from "node:crypto";
import {Fault,type Context} from "../common.js";
import {argv,check,CHUNK,digest,effect,id,integer,sha,verifyResult,type Args,type Profile,type Request} from "./shared.js";

const MAX=1024*1024;
const mutations=new Set(["file.write","file.commit","file.abort","gui.launch","gui.close","command","job.cancel","bridge.maintenance"]);
const mismatch=()=>new Fault("PROTOCOL_MISMATCH","Invalid guest protocol or correlation ID");
export function endpoint(p:Profile){
  const {host}=p;
  if(typeof host!=="string"||!isIPv4(host)||! /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.)/.test(host))
    throw new Fault("ENDPOINT_DENIED","Require a registered private IPv4 endpoint");
  return {host,port:integer(p.port,1,65535)};
}

// The old unauthenticated diagnostic never establishes trust or forwards any token.
export async function legacyDiagnostic(p:Profile,ctx:Context){
  const ep=endpoint(p),ms=check(ctx);
  return new Promise<Args>((resolve,reject)=>{
    const req=get({...ep,path:"/health",agent:false,signal:ctx.signal,maxHeaderSize:8192},res=>{
      resolve({reachable:true,statusCode:res.statusCode,protocol:"legacy-http",ready:false,capabilities:[],upgradeRequired:true});
      res.destroy();
    });
    const timer=setTimeout(()=>req.destroy(new Error("deadline")),ms);
    req.once("close",()=>clearTimeout(timer));
    req.on("error",()=>reject(new Fault("LEGACY_UNAVAILABLE","Legacy HTTP diagnostic unavailable")));
  });
}
export function frame(value:Args){
  const b=Buffer.from(JSON.stringify(value));
  if(b.length>MAX)throw new Fault("FRAME_LIMIT","Request exceeds bridge frame limit");
  const h=Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h,b]);
}
export function reply(data:Args,op:string,requestId:string){
  if(!data||data.v!==3||data.id!==requestId||typeof data.ok!=="boolean"||!data.result||
    typeof data.result!=="object"||Array.isArray(data.result))throw mismatch();
  if(!data.ok){
    if(data.result.timedOut || data.result.drainIncomplete || data.code==="EFFECT_UNVERIFIED")throw effect();
    const code=typeof data.code==="string"&&/^[A-Z0-9_]{1,80}$/.test(data.code)?data.code:"BRIDGE_FAILED";
    const exitCode=Number.isInteger(data.result.exitCode)?data.result.exitCode:undefined;
    throw new Fault(code,"Guest rejected the request",{exitCode});
  }
  return op==="operation"?data.result:verifyResult(op,data.result);
}
async function credentials(p:Profile){
  const {certFile,keyFile}=p;
  if(typeof certFile!=="string"||typeof keyFile!=="string"||!isAbsolute(certFile)||!isAbsolute(keyFile))
    throw new Fault("BRIDGE_CREDENTIALS","Provide local client certificate and key references");
  try {
    const [cert,key]=await Promise.all([readFile(certFile),readFile(keyFile)]);
    return {key,cert};
  }catch {throw new Fault("BRIDGE_CREDENTIALS","Cannot load client credentials")}
}
async function tlsCall(p:Profile,pin:string,auth:Awaited<ReturnType<typeof credentials>>,body:Buffer,
  ctx:Context,op:string,reqId:string){
  const addr=endpoint(p);
  const ms=check(ctx);
  return new Promise<Args>((resolve,reject)=>{
    let settled=false,sent=false,length=0,head=0,offset=0;
    const header=Buffer.alloc(4);
    let content=Buffer.alloc(0);
    // An exact, pre-enrolled DER fingerprint authenticates a private, often self-signed server.
    // No application bytes can leave before the fingerprint and dates are checked.
    const socket=connect({...addr,...auth,minVersion:"TLSv1.2",maxVersion:"TLSv1.2",rejectUnauthorized:false});
    const timer=setTimeout(()=>end(new Fault("TIMEOUT","Bridge deadline expired")),ms);
    function stop(){end(new Fault("CANCELLED","Bridge request cancelled"))}
    function end(error?:unknown,result?:Args,known=false){
      if(settled)return;
      settled=true;clearTimeout(timer);ctx.signal?.removeEventListener("abort",stop);socket.destroy();
      if(error)reject(sent && mutations.has(op) && !known?effect():error);
      else resolve(result!);
    }
    ctx.signal?.addEventListener("abort",stop,{once:true});
    socket.once("secureConnect",()=>{
      const cert=socket.getPeerCertificate(),now=Date.now();
      if(!cert.raw||sha(cert.raw)!==pin||!(Date.parse(cert.valid_from)<=now&&now<Date.parse(cert.valid_to)))
        return end(new Fault("IDENTITY_CHANGED","Bridge certificate does not match the registered pin or validity interval"));
      if(ctx.signal?.aborted||Date.now()>=ctx.deadline)return stop();
      sent=true;socket.write(body);
    });
    socket.on("error",()=>end(new Fault("BRIDGE_UNAVAILABLE","TLS handshake or bridge request failed")));
    socket.on("close",()=>end(new Fault("BRIDGE_DISCONNECTED","Incomplete guest response")));
    socket.on("data",(b:Buffer)=>{
      if(settled)return;
      if(!sent)return end(mismatch());
      if(head<4){
        const n=Math.min(4-head,b.length);b.copy(header,head,0,n);head+=n;b=b.subarray(n);
        if(head<4)return;
        length=header.readUInt32BE();
        if(!length||length>MAX)return end(mismatch());
        content=Buffer.allocUnsafe(length);
      }
      if(offset+b.length>length)return end(mismatch());
      b.copy(content,offset);offset+=b.length;
      if(offset!==length)return;
      try{
        const obj=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(content));
        end(undefined,reply(obj,op,reqId));
      }catch(e){
        end(e instanceof Fault?e:mismatch(),undefined,e instanceof Fault&&e.code!=="PROTOCOL_MISMATCH");
      }
    });
  });
}

export async function bridgeSession(p:Profile,op:string,a:Args,ctx:Context,files:(request:Request)=>Promise<Args>) {
  check(ctx); endpoint(p);
  const pin=digest(p.serverSha256),sessionId=id(a.sessionId);
  if(op!=="connect" && op!=="disconnect" && (!a.expectedIdentity || typeof a.expectedIdentity!=="string" || !a.expectedIdentity.startsWith(pin+".")))
    throw new Fault("IDENTITY_CHANGED","Session is bound to a different bridge");
  const auth=await credentials(p);
  const operationId=id(a.operationId??randomUUID());
  const request:Request=async (method,args)=>{
    check(ctx);
    const requestId=method==="file.commit"||(method===op&&method!=="file.write")?operationId:randomUUID();
    const body=frame({v:3,id:requestId,op:method,sessionId,args,expiresAt:Math.min(ctx.deadline,Date.now()+110000)});
    try{return await tlsCall(p,pin,auth,body,ctx,method,requestId)}
    catch(e){
      if(e instanceof Fault)throw e;
      throw new Fault("BRIDGE_CREDENTIALS","Cannot initialize authenticated TLS");
    }
  };
  if(op==="connect"){
    const v=await request(op,{});
    if(v.version!==3||v.sessionId!==sessionId||!v.bootId||!v.instanceId||!Array.isArray(v.capabilities)||
      !v.capabilities.every((s:unknown)=>typeof s==="string")||v.maxChunkBytes!==CHUNK||v.maxRequestBytes!==MAX)
      throw mismatch();
    if(v.ready!==true)throw new Fault("BRIDGE_NOT_READY","Guest is not ready");
    return {...v,binding:pin,identity:pin+"."+sha(JSON.stringify([v.instanceId,v.bootId]))};
  }
  if(op==="disconnect")return request(op,{});
  if(op==="files"||op.startsWith("file."))return files(request);
  let payload:Args;
  switch(op){
    case "command":
      if(!["utf-8","gbk","oem"].includes(a.encoding??"utf-8"))throw new Fault("INVALID_ENCODING","Unsupported command encoding");
      payload={...argv(a),encoding:a.encoding??"utf-8"};break;
    case "gui.launch":
      if(typeof a.app!=="string"||!a.app||a.app.length>128)throw new Fault("INVALID_ARGUMENT","Application alias required");
      payload={app:a.app};break;
    case "gui.close":payload={launchId:id(a.launchId)};break;
    case "gui":payload=a.launchId===undefined?{}:{launchId:id(a.launchId)};break;
    case "job.cancel":case "operation":payload={operationId:id(a.targetOperationId)};break;
    case "bridge.maintenance":payload={seconds:integer(a.seconds,1,3600)};break;
    default:throw new Fault("UNSUPPORTED","Unknown bridge operation");
  }
  if(mutations.has(op))await ctx.beforeDispatch?.();
  const result=await request(op,payload);
  return op==="operation"?{receipt:result}:result;
}
