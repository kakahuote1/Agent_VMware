import {createHash} from "node:crypto";
import {Fault, type Context} from "../common.js";

export interface Profile {
  kind:"ssh"|"bridge"|"bridge-v2";
  workspace:string;
  hostRoot:string;
  alias?:string;
  sshConfig?:string;
  knownHosts?:string;
  host?:string;
  port?:number;
  serverSha256?:string;
  certFile?:string;
  keyFile?:string;
  maxTransferBytes?:number;
  [k:string]:any;
}
export type Args = Record<string,any>;
export type Request = (op:string, args:Args) => Promise<Args>;
export const CHUNK = 256 * 1024;
export const sha = (b:string|Buffer) => createHash("sha256").update(b).digest("hex");
export function childEnvironment():NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^agent_vmware_/i.test(name)));
}

export function check(ctx:Context) {
  if(ctx.signal?.aborted) throw new Fault("CANCELLED","Guest request cancelled");
  const ms = ctx.deadline-Date.now();
  if(!Number.isSafeInteger(ms) || ms<=0) throw new Fault("TIMEOUT","Guest deadline expired");
  return Math.min(ms, 2_147_483_647);
}
export function id(value:unknown):string {
  if(typeof value!=="string" || !/^[A-Za-z0-9_-]{1,80}$/.test(value)) throw new Fault("INVALID_ARGUMENT","Invalid operation, transfer or session ID");
  return value;
}
export function integer(value:unknown,min:number,max:number):number {
  if(typeof value!=="number" || !Number.isSafeInteger(value) || value<min || value>max) throw new Fault("INVALID_ARGUMENT","Number outside the accepted range",{min,max});
  return value;
}
export function digest(value:unknown) {
  if(typeof value!=="string" || !/^[a-f0-9]{64}$/i.test(value)) throw new Fault("INVALID_DIGEST","Expected SHA-256");
  return value.toLowerCase();
}
export function bytes(value:unknown,max=CHUNK):Buffer {
  if(typeof value!=="string" || value.length>Math.ceil(max/3)*4) throw new Fault("INVALID_CONTENT","Missing or oversized base64");
  const data=Buffer.from(value,"base64");
  if(data.length>max || data.toString("base64")!==value) throw new Fault("INVALID_CONTENT","Malformed or oversized base64");
  return data;
}
export function workspacePath(input:unknown,root=false):string {
  if(typeof input!=="string" || !input.startsWith("workspace:/") || input.length>4096) throw new Fault("PATH_DENIED","Use workspace:/relative/name");
  const rel=input.slice(11);
  if(root && !rel) return input;
  segments(rel);
  return input;
}
export function segments(rel:string):string[] {
  const parts=rel.split("/");
  if(parts.some(s=>!s || s==="." || s===".." || /[:\\\0-\x1f]/u.test(s) || /^\.avm-/i.test(s) || /[\ud800-\udfff]/u.test(s))) throw new Fault("PATH_DENIED","Invalid or reserved path segment");
  return parts;
}
export function utf8(b:Buffer,more:boolean) {
  let text:string;
  try { text = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(b,{stream:more}); }
  catch { throw new Fault("INVALID_UTF8","Use base64 for binary or non-UTF-8 data"); }
  const count=Buffer.byteLength(text);
  if(count===0 && b.length>0) throw new Fault("READ_LIMIT_TOO_SMALL","Increase maxBytes for this code point");
  return {text,count};
}
export function argv(a:Args) {
  const list=a.argv??[];
  if(typeof a.program!=="string" || !a.program || !Array.isArray(list) || list.length>512 ||
    [a.program,...list].some(s=>typeof s!=="string" || s.includes("\0") || /[\ud800-\udfff]/u.test(s)) ||
    Buffer.byteLength([a.program,...list].join(" "))>65536)
    throw new Fault("INVALID_ARGUMENT","Use a program and bounded string argv");
  return {program:a.program as string,args:list as string[],cwd:workspacePath(a.cwd??"workspace:/",true),maxBytes:integer(a.maxBytes??65536,1,65536)};
}
export function effect() {
  return new Fault("EFFECT_UNVERIFIED","Guest may have received the operation. Verify its outcome before retrying.",{effect:"unknown",retryable:false});
}
export function verifyResult(op:string,v:Args) {
  if(!v || typeof v!=="object" || Array.isArray(v)) throw new Fault("PROTOCOL_ERROR","Missing guest result");
  if((op!=="job.status" && v.timedOut) || v.drainTimeout || v.drainTimedOut) throw effect();
  if(v.ok===false || (op==="command" && v.exitCode!==0)) {
    if(op==="command" && !Number.isInteger(v.exitCode)) throw effect();
    throw new Fault("GUEST_FAILED","Guest operation failed",{exitCode:v.exitCode,truncated:!!v.truncated});
  }
  return v;
}
