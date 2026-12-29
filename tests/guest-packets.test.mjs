import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { Sftp } from "../dist/guest/sftp.js";
import { childEnvironment } from "../dist/guest/shared.js";

function u32(n){const b=Buffer.alloc(4);b.writeUInt32BE(n);return b}
function field(s){return Buffer.concat([u32(Buffer.byteLength(s)),Buffer.from(s)])}
const ctx=()=>({deadline:Date.now()+2000});
function fake(action){
  const child=Object.assign(new EventEmitter(),{
    stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,killed:false,
    kill(){this.killed=true},
    stdin:new Writable({write(data,enc,done){
      const out=action(data);
      if(out){
        const packet=Buffer.concat([u32(out.length),out]);
        child.stdout.write(packet.subarray(0,2));
        child.stdout.write(packet.subarray(2));
      }
      done();
    }})
  });
  return new Sftp(child);
}
test("K04 checks OpenSSH statvfs unreserved space before any staged bytes",async()=>{
  const s=fake(b=>{
    if(b[4]===1)return Buffer.concat([Buffer.from([2]),u32(3),field("statvfs@openssh.com"),field("2")]);
    assert.equal(b[4],200);
    const fields=Buffer.alloc(88);
    fields.writeBigUInt64BE(4096n,0);fields.writeBigUInt64BE(512n,8);
    fields.writeBigUInt64BE(1000n,24);fields.writeBigUInt64BE(2n,32);
    return Buffer.concat([Buffer.from([201]),b.subarray(5,9),fields]);
  });
  await s.init(ctx());
  await s.checkSpace(ctx(),"/workspace",1024);
  await assert.rejects(s.checkSpace(ctx(),"/workspace",1025),{code:"INSUFFICIENT_SPACE"});
  s.close();
});
test("K02 K05 K06 abort and late disconnected channel are both terminal",async()=>{
  const s=fake(()=>null);
  const abort=new AbortController();
  const r=s.init({...ctx(),signal:abort.signal});
  abort.abort();await assert.rejects(r,{code:"CANCELLED"});assert.equal(s.ended,true);
  await assert.rejects(s.init(ctx()),{code:"CANCELLED"});
});
test("K06 rejects oversized handles, unexpected packet identifiers and incomplete reads",async()=>{
  for(const response of [
    b=>Buffer.concat([Buffer.from([102]),b.subarray(5,9),field("x".repeat(257))]),
    ()=>Buffer.concat([Buffer.from([102]),u32(42),field("x")])
  ]){
    const s=fake(response);
    await assert.rejects(s.open(ctx(),"/workspace/path","read"),{code:"SFTP_PROTOCOL"});
    s.close();
  }
  const s=fake(b=>Buffer.concat([Buffer.from([101]),b.subarray(5,9),u32(1)]));
  await assert.rejects(s.readExact(ctx(),Buffer.from("h"),0,1),{code:"READ_INCOMPLETE"});
  s.close();
});
test("K04 needs a server atomic extension before replacing an existing file",async()=>{
  const s=fake(()=>{throw new Error("No rename should be submitted")});
  await assert.rejects(s.atomicallyCommit(ctx(),"a","b",true),{code:"ATOMIC_REPLACE_UNAVAILABLE"});
  s.close();
});
test("K01 child SSH and atomic helpers do not inherit Agent VMware environment",()=>{
  const old=process.env.AGENT_VMWARE_TEST_CANARY;
  try {
    process.env.AGENT_VMWARE_TEST_CANARY="not-for-child";
    assert.equal(Object.keys(childEnvironment()).some(k=>/^agent_vmware_/i.test(k)),false);
  }finally{
    if(old===undefined)delete process.env.AGENT_VMWARE_TEST_CANARY;
    else process.env.AGENT_VMWARE_TEST_CANARY=old;
  }
});
