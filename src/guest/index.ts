import {Fault,type Context} from "../common.js";
import {bridgeSession,legacyDiagnostic} from "./bridge.js";
import {fileCall} from "./files.js";
import {sshSession} from "./ssh.js";
import {check,type Args,type Profile,type Request} from "./shared.js";

export type {Profile} from "./shared.js";
export {closeSSH} from "./ssh.js";

export async function guestCall(p:Profile,op:string,a:Args,ctx:Context):Promise<Args>{
  check(ctx);
  if(op==="guest.operation")op="operation";
  const files=(request:Request)=>fileCall(p,op,a,ctx,request);
  try{
    switch(p.kind){
      case "ssh":return await sshSession(p,op,a,ctx,files);
      case "bridge":return await bridgeSession(p,op,a,ctx,files);
      case "bridge-v2":
        if(op==="connect"||op==="diagnostic")return await legacyDiagnostic(p,ctx);
        throw new Fault("UPGRADE_REQUIRED","Legacy bridge supports only unauthenticated diagnostics");
      default:throw new Fault("CHANNEL_REQUIRED","No registered guest channel");
    }
  }catch(e){
    if(e instanceof Fault)throw e;
    throw new Fault("GUEST_IO","Guest or staging I/O failed",{reason:(e as NodeJS.ErrnoException).code??"UNKNOWN"});
  }
}
