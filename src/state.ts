import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
import {Fault,ensure,digest} from "./common.js";

export interface Target {id:string; generation:number; fingerprint:string; frozen:string|null; power:string|null; incarnation:string|null}
export interface Receipt {operationId:string; vmId:string; generation:number; phase:string; action:string; code:string|null; owner:string; effect:string; started:number; updated:number; fingerprint:string; requestId:string; summary:string|null}
const LEASE=30000;
const IDLE=15*60000;
export class State {
  private db:DatabaseSync;
  constructor(path:string,private now:()=>number=Date.now) {
    this.db=new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout=1500; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec([
      "CREATE TABLE IF NOT EXISTS machines(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,generation INTEGER NOT NULL,frozen TEXT,power TEXT,incarnation TEXT)",
      "CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,vmId TEXT,owner TEXT,generation INTEGER,identity TEXT,expires INTEGER)",
      "CREATE TABLE IF NOT EXISTS leases(vmId TEXT PRIMARY KEY,op TEXT UNIQUE,expires INTEGER)",
      "CREATE TABLE IF NOT EXISTS operations(operationId TEXT PRIMARY KEY,vmId TEXT,generation INTEGER,owner TEXT,requestId TEXT,fingerprint TEXT,action TEXT,phase TEXT,code TEXT,effect TEXT,started INTEGER,updated INTEGER,summary TEXT, UNIQUE(vmId,owner,requestId))",
      "CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,vmId TEXT,owner TEXT,generation INTEGER,fingerprint TEXT,expires INTEGER,used INTEGER,preview TEXT,granted INTEGER)",
      "CREATE TABLE IF NOT EXISTS workflows(id TEXT PRIMARY KEY,vmId TEXT,owner TEXT,generation INTEGER,fingerprint TEXT,completed INTEGER,cancelled INTEGER)",
      "CREATE TABLE IF NOT EXISTS transfers(id TEXT PRIMARY KEY,vmId TEXT,owner TEXT,generation INTEGER,fingerprint TEXT,bytes INTEGER,total INTEGER,updated INTEGER)",
      "CREATE INDEX IF NOT EXISTS ops_machine ON operations(vmId,updated)"
    ].join(";"));
    this.run("DELETE FROM approvals WHERE expires<=?",this.now());
    this.run("DELETE FROM sessions WHERE expires<=?",this.now());
  }
  close(){this.db.close();}
  private run(sql:string,...args:any[]){return this.db.prepare(sql).run(...args);}
  private one(sql:string,...args:any[]):any{return this.db.prepare(sql).get(...args);}
  private tx<T>(fn:()=>T):T {
    this.db.exec("BEGIN IMMEDIATE");
    try {const v=fn();this.db.exec("COMMIT");return v;}
    catch(e){this.db.exec("ROLLBACK");throw e;}
  }
  target(id:string):Target{return this.one("SELECT * FROM machines WHERE id=?",id);}
  private bump(id:string){
    this.run("UPDATE machines SET generation=generation+1,incarnation=NULL,power=NULL WHERE id=?",id);
    this.run("DELETE FROM sessions WHERE vmId=?",id);
    this.run("DELETE FROM approvals WHERE vmId=?",id);
  }
  observe(id:string,fingerprint:string):Target {
    return this.tx(()=>{
      const old=this.target(id);
      if(!old) this.run("INSERT INTO machines(id,generation,fingerprint) VALUES(?,1,?)",id,fingerprint);
      else if(old.fingerprint!==fingerprint){
        this.bump(id);
        this.run("UPDATE machines SET fingerprint=? WHERE id=?",fingerprint,id);
      }
      this.expire(id);
      return this.target(id);
    });
  }
  observePower(t:Target,state:string,timedOut=false) {
    return this.tx(()=>{
      this.check(t);
      if(this.one("SELECT op FROM leases WHERE vmId=?",t.id)) return this.target(t.id);
      const old=this.target(t.id).power;
      // A timed-out observation cannot prove a power transition. Quarantine the
      // existing running session until a new observation confirms it. Do not
      // keep approvals valid across the gap, even for the same guest.
      if(state==="unknown"&&timedOut&&(old==="running"||old==="unverified")){
        this.run("UPDATE machines SET power='unverified' WHERE id=?",t.id);
        this.run("DELETE FROM approvals WHERE vmId=?",t.id);
        return this.target(t.id);
      }
      const previous=old==="unverified"?"running":old;
      if(previous && previous!==state)this.bump(t.id);
      this.run("UPDATE machines SET power=? WHERE id=?",state,t.id);
      return this.target(t.id);
    });
  }
  invalidate(t:Target) {this.tx(()=>{this.check(t);this.bump(t.id);});}
  private requirePower(t:Target) {
    ensure(this.target(t.id)?.power!=="unverified","POWER_UNVERIFIED","电源探测超时，请先重新查询状态并核实运行证据");
  }
  check(t:Target) {
    const m=this.target(t.id);
    ensure(m && t.generation===m.generation && m.fingerprint===t.fingerprint,"STALE_GENERATION","机器状态或登记已变化，请重新检查");
  }
  openSession(t:Target,owner:string,id:string,identity:string) {
    return this.tx(()=>{
      this.check(t);
      this.requirePower(t);
      ensure(!this.one("SELECT op FROM leases WHERE vmId=?",t.id),"BUSY","机器正在变更");
      const old=this.target(t.id).incarnation;
      if(old && old!==identity) this.bump(t.id);
      this.run("UPDATE machines SET incarnation=? WHERE id=?",identity,t.id);
      const m=this.target(t.id);
      this.run("INSERT INTO sessions VALUES(?,?,?,?,?,?)",id,t.id,owner,m.generation,identity,this.now()+IDLE);
      return m.generation;
    });
  }
  session(t:Target,owner:string,id:string):string {
    return this.tx(()=>{
      this.check(t);
      this.requirePower(t);
      const row=this.one("SELECT * FROM sessions WHERE id=? AND owner=? AND vmId=? AND generation=? AND expires>?",id,owner,t.id,t.generation,this.now());
      ensure(row,"SESSION_INVALID","连接已过期或不属于当前任务，请重新连接");
      this.run("UPDATE sessions SET expires=? WHERE id=?",this.now()+IDLE,id);
      return row.identity;
    });
  }
  disconnect(owner:string,id?:string){
    if(id) this.run("DELETE FROM sessions WHERE id=? AND owner=?",id,owner);
    else this.run("DELETE FROM sessions WHERE owner=?",owner);
  }
  private expire(vm:string) {
    const lease=this.one("SELECT op FROM leases WHERE vmId=? AND expires<=?",vm,this.now());
    if(!lease) return;
    const op:Receipt=this.one("SELECT * FROM operations WHERE operationId=?",lease.op);
    const unsafe=op.phase!=="pending";
    this.run("UPDATE operations SET phase=?,code=?,effect=?,updated=? WHERE operationId=?",unsafe?"unknown":"failed","LEASE_EXPIRED",unsafe?"unknown":"none",this.now(),lease.op);
    if(unsafe) this.run("UPDATE machines SET frozen=? WHERE id=?",lease.op,vm);
    this.run("DELETE FROM leases WHERE op=?",lease.op);
  }
  begin(t:Target,owner:string,request:string,action:string,fingerprint:string,approval?:string) {
    return this.tx(()=>{
      this.check(t);
      this.requirePower(t);
      const old:Receipt=this.one("SELECT * FROM operations WHERE vmId=? AND owner=? AND requestId=?",t.id,owner,request);
      if(old) {
        ensure(old.fingerprint===fingerprint && old.generation===t.generation,"REQUEST_CONFLICT","请求编号已用于不同参数或代次",{operationId:old.operationId});
        return {operationId:old.operationId,replayed:true,receipt:old};
      }
      if(approval!==undefined){
        const available=this.one("SELECT id FROM approvals WHERE id=? AND vmId=? AND owner=? AND generation=? AND fingerprint=? AND used=0 AND granted=1 AND expires>?",approval,t.id,owner,t.generation,fingerprint,this.now());
        ensure(available,"APPROVAL_INVALID","本机审批尚未授权或与请求不匹配。未派发操作。");
      }
      const frozen=this.target(t.id).frozen;
      ensure(!frozen,"RECONCILE_REQUIRED","本机存在未核实写操作，须在本地复核",{operationId:frozen});
      ensure(!this.one("SELECT op FROM leases WHERE vmId=?",t.id),"BUSY","同一台机器已有变更正在执行");
      const id=randomUUID(),now=this.now();
      this.run("INSERT INTO operations VALUES(?,?,?,?,?,?,?,'pending',NULL,'none',?,?,NULL)",id,t.id,t.generation,owner,request,fingerprint,action,now,now);
      this.run("INSERT INTO leases VALUES(?,?,?)",t.id,id,now+LEASE);
      return {operationId:id,replayed:false,receipt:null};
    });
  }
  renew(op:string):boolean {
    return !!this.run("UPDATE leases SET expires=? WHERE op=? AND expires>?",this.now()+LEASE,op,this.now()).changes;
  }
  dispatch(t:Target,op:string,binding:string,approval:string|undefined,owner:string,changesGeneration:boolean) {
    return this.tx(()=>{
      this.check(t);
      ensure(this.renew(op),"LEASE_LOST","操作租约已失效");
      if(approval!==undefined){
        const result=this.run("UPDATE approvals SET used=1 WHERE id=? AND vmId=? AND owner=? AND generation=? AND fingerprint=? AND used=0 AND granted=1 AND expires>?",approval,t.id,owner,t.generation,binding,this.now());
        ensure(result.changes,"APPROVAL_INVALID","本机独立审批已过期、未授权、已使用或内容发生变化");
      }
      ensure(this.run("UPDATE operations SET phase='dispatching',effect='unknown',updated=? WHERE operationId=? AND phase='pending'",this.now(),op).changes,"DUPLICATE_DISPATCH","不能重复派发");
      if(changesGeneration) this.bump(t.id);
      return this.target(t.id).generation;
    });
  }
  finish(vm:string,id:string,phase:"verified"|"failed"|"unknown"|"unobserved",code:string|null,summary?:object){
    this.tx(()=>{
      ensure(this.one("SELECT op FROM leases WHERE vmId=? AND op=? AND expires>?",vm,id,this.now()),"LEASE_LOST","操作租约已失效，需核实结果",{operationId:id});
      this.run("UPDATE operations SET phase=?,code=?,effect=CASE WHEN ?='verified' THEN 'confirmed' WHEN phase='pending' THEN 'none' WHEN ? IN ('unknown','unobserved') THEN ? ELSE 'failed' END,updated=?,summary=? WHERE operationId=?",phase,code,phase,phase,phase,this.now(),summary?JSON.stringify(summary):null,id);
      if(phase==="unknown") this.run("UPDATE machines SET frozen=? WHERE id=?",id,vm);
      this.run("DELETE FROM leases WHERE op=?",id);
    });
  }
  receipt(vm:string,owner:string,id:string) {
    const row:Receipt=this.one("SELECT * FROM operations WHERE operationId=? AND vmId=? AND owner=?",id,vm,owner);
    ensure(row,"NOT_FOUND","操作号不属于此调用方或机器");
    const {fingerprint,owner:_,summary,...safe}=row;
    return {...safe,summary:summary?JSON.parse(summary):undefined};
  }
  recovery(id:string,op:string,note:string) {
    this.tx(()=>{
      ensure(note.trim().length>=12,"REVIEW_REQUIRED","请记录复核依据");
      ensure(this.run("UPDATE machines SET frozen=NULL WHERE id=? AND frozen=?",id,op).changes,"CONFLICT","待核实操作已变化");
      this.run("UPDATE operations SET phase='reviewed',summary=?,updated=? WHERE operationId=?",JSON.stringify({reviewDigest:digest(note)}),this.now(),op);
      this.bump(id);
    });
  }
  preview(t:Target,owner:string,fingerprint:string,preview:object) {
    const id=randomUUID(),expires=this.now()+600000;
    this.check(t);this.requirePower(t);
    this.run("DELETE FROM approvals WHERE expires<=?",this.now());
    this.run("INSERT INTO approvals VALUES(?,?,?,?,?,?,0,?,0)",id,t.id,owner,t.generation,fingerprint,expires,JSON.stringify(preview));
    return {approvalId:id,expires,preview};
  }
  approval(id:string){
    const a=this.one("SELECT * FROM approvals WHERE id=? AND expires>? AND used=0",id,this.now());
    ensure(a && this.target(a.vmId)?.generation===a.generation,"APPROVAL_INVALID","待确认操作不存在或已失效");
    return {id,vmId:a.vmId,owner:a.owner,generation:a.generation,expires:a.expires,preview:JSON.parse(a.preview)};
  }
  grant(id:string) {
    this.tx(()=>{this.approval(id);this.run("UPDATE approvals SET granted=1 WHERE id=?",id);});
  }
  workflow(t:Target,owner:string,id:string,fp:string,mode:"execute"|"resume"|"cancel") {
    return this.tx(()=>{
      this.check(t);
      const old=this.one("SELECT * FROM workflows WHERE id=? AND owner=? AND vmId=?",id,owner,t.id);
      if(!old){
        ensure(mode==="execute"&&!this.one("SELECT id FROM workflows WHERE id=?",id),"WORKFLOW_UNKNOWN","找不到本次工作流");
        this.run("INSERT INTO workflows VALUES(?,?,?,?,?,0,0)",id,t.id,owner,t.generation,fp);
        return 0;
      }
      ensure(old.generation===t.generation && (mode==="cancel"||old.fingerprint===fp),"WORKFLOW_CONFLICT","工作流内容或代次发生变化");
      if(mode==="cancel")this.run("UPDATE workflows SET cancelled=1 WHERE id=?",id);
      else ensure(!old.cancelled,"CANCELLED","工作流已取消");
      return old.completed as number;
    });
  }
  completeStep(id:string,index:number) {
    ensure(this.run("UPDATE workflows SET completed=? WHERE id=? AND completed=? AND cancelled=0",index+1,id,index).changes,"WORKFLOW_CONFLICT","工作流已中止或位置发生变化");
  }
  transfer(t:Target,owner:string,id:string,fp?:string,bytes=0,total=0) {
    return this.tx(()=>{
      const old=this.one("SELECT * FROM transfers WHERE id=?",id);
      if(old)ensure(old.owner===owner && old.vmId===t.id && old.generation===t.generation && (!fp||fp===old.fingerprint),"TRANSFER_CONFLICT","传输归属或内容已变化");
      if(!fp){ensure(old,"NOT_FOUND","传输不存在");return {bytes:old.bytes,total:old.total,updated:old.updated};}
      this.run("INSERT OR REPLACE INTO transfers VALUES(?,?,?,?,?,?,?,?)",id,t.id,owner,t.generation,fp,bytes,total,this.now());
    });
  }
}
