using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    internal sealed class Backend {
        sealed class Session {
            internal string Client;
            internal long Expires;
            internal readonly string LiveOwner=Guid.NewGuid().ToString("N");
        }
        readonly string state, instanceId, bootId, maintenance, receipts;
        readonly Workspace workspace;
        readonly Interactive gui;
        readonly Commands commands=new Commands();
        readonly Map programs;
        readonly Dictionary<string,Session> sessions=new Dictionary<string,Session>();
        readonly SemaphoreSlim control = new SemaphoreSlim(4);
        readonly SemaphoreSlim transfers = new SemaphoreSlim(1);
        readonly SemaphoreSlim processes = new SemaphoreSlim(2);
        readonly SemaphoreSlim desktop = new SemaphoreSlim(1);
        readonly object receiptGate = new object();
        readonly object modeGate = new object();
        int active;
        [DllImport("ntdll.dll")]
        static extern int NtQuerySystemInformation(int kind, byte[] data, int capacity, out int returned);
        static string BootIdentity() {
            // SystemBootEnvironmentInformation begins with the GUID for this boot.
            byte[] info = new byte[64];
            int n;
            if(NtQuerySystemInformation(90,info,info.Length,out n)!=0 || n<16) return "unknown-"+Guid.NewGuid().ToString("N");
            return Wire.Hex(info).Substring(0,32);
        }
        internal Backend(Map config) {
            state=Wire.Text(config,"state");
            programs=Wire.Object(config,"programs");
            workspace=new Workspace(Wire.Text(config,"workspace"));
            gui=new Interactive(state,Wire.Object(config,"apps"));
            instanceId=Guid.NewGuid().ToString("N");
            bootId=BootIdentity();
            maintenance=Path.Combine(state,"maintenance.json");
            receipts=Path.Combine(state,"receipts");
            Directory.CreateDirectory(receipts);
            Workspace.CheckAncestors(receipts);
        }
        internal bool Paused {
            get { return File.Exists(maintenance) && Wire.Num(Wire.Load(maintenance),"until",long.MaxValue)>Wire.Now; }
        }
        static string Token(string owner,string id) { return Wire.Key(owner+"\n"+id); }
        internal static void CheckRequest(Map req) {
            Wire.Require(Wire.Num(req,"v",3)==3,"PROTOCOL_MISMATCH");
            Wire.Id(req,"id");
            Wire.Id(req,"sessionId");
            Wire.Budget(Wire.Num(req,"expiresAt",long.MaxValue));
        }
        object Connect(string client,bool admin,string sid) {
            lock(sessions) {
                foreach(string key in new List<string>(sessions.Keys))
                    if(sessions[key].Expires<=Wire.Now) sessions.Remove(key);
                Session old;
                Wire.Require(!sessions.TryGetValue(sid,out old)||old.Client==client,"SESSION_CONFLICT");
                Wire.Require(sessions.Count<128,"BUSY");
                Session session=old??new Session {Client=client};
                session.Expires=Wire.Now+900000;
                sessions[sid]=session;
            }
            var caps=new List<string>{"files","file.stat","file.read","file.write","file.pending","file.commit",
                "file.abort","file.upload","file.download","operation","disconnect"};
            if(programs.Count>0) caps.AddRange(new[]{"command","job.start","job.status","job.cancel"});
            bool interactive=!admin && gui.Ready;
            bool capture=interactive && gui.DesktopReady;
            if (interactive) {caps.Add("gui");caps.Add("gui.launch");caps.Add("gui.close");}
            if (capture) caps.AddRange(new[]{"desktop.observe","desktop.capture","desktop.act"});
            if (admin) {
                caps.Clear();
                caps.AddRange(new[]{"bridge.maintenance","operation","disconnect"});
                interactive=false;
            }
            return new {version=3,instanceId=instanceId,bootId=bootId,sessionId=sid,
                capabilities=caps,maxChunkBytes=Wire.Chunk,maxRequestBytes=Wire.MaxFrame,
                interactive=interactive,ready=!Paused,maintenance=Paused,capture=capture};
        }
        object Execute(string owner,string id,string op,Map a,long until,bool admin,string liveOwner) {
            Wire.Budget(until);
            if(op=="command") return commands.Run(programs,workspace,a,Token(liveOwner,id),until);
            if(op=="job.start") return commands.Begin(programs,workspace,a,Token(liveOwner,id),id,until);
            if(op=="job.status"||op=="job.cancel") {
                string target=Wire.Id(a,"operationId");
                Wire.Require(a.Count==1);
                string token=Token(liveOwner,target);
                return op=="job.status"?commands.Status(token):commands.Cancel(token,target,until);
            }
            if(op=="bridge.maintenance") {
                Wire.Require(admin,"ADMIN_REQUIRED");
                long seconds=Wire.Num(a,"seconds",3600);
                Wire.Require(seconds>0);
                lock(modeGate) {
                    Wire.Require(active==1 && !commands.Active,"BUSY");
                    var marker=new {maintenance=true,until=Wire.Now+seconds*1000};
                    Wire.Publish(maintenance,marker,true);
                    return marker;
                }
            }
            if(op=="gui"||op=="gui.launch"||op=="gui.close"||Desktop.Supports(op)) return gui.Request(liveOwner,id,op,a,until);
            if(op=="files"||op=="file.stat"||op=="file.read"||op=="file.write"||
               op=="file.commit"||op=="file.pending"||op=="file.abort") {
                object result=workspace.Handle(op,a,owner,until);
                if(op=="file.stat" && Wire.Text(a,"path")=="workspace:/")
                    Wire.Publish(Path.Combine(state,"verified.json"),new {instanceId=instanceId,version=3,at=Wire.Now},true);
                return result;
            }
            throw new Rejected("UNSUPPORTED");
        }
        static object FromReceipt(Map record) {
            Wire.Require(Wire.Text(record,"phase")!="dispatching","EFFECT_UNVERIFIED");
            if(!Wire.Flag(record,"ok")) throw new Rejected(Wire.Text(record,"code"),record["result"]);
            return record["result"];
        }
        static object Metadata(string op,object result) {
            if(op!="command" || result==null) return result;
            var data=Wire.Parse(Wire.Json(result));
            data.Remove("stdout");
            data.Remove("stderr");
            data["replayed"]=true;
            return data;
        }
        object Tracked(string owner,string id,string op,Map a,long until,bool admin,string liveOwner) {
            string path=Path.Combine(receipts,Token(owner,id)+".json");
            string hash=Wire.Key(op+"\n"+Wire.Json(a));
            lock(receiptGate) {
                if(File.Exists(path)) {
                    var prior=Wire.Load(path);
                    Wire.Require(Wire.Text(prior,"requestHash")==hash,"REQUEST_CONFLICT");
                    return FromReceipt(prior);
                }
                Wire.Publish(path,new {requestHash=hash,phase="dispatching",at=Wire.Now},false);
            }
            object result;
            try { result=Execute(owner,id,op,a,until,admin,liveOwner); }
            catch(Exception ex) {
                var err=ex as Rejected ?? new Rejected("EFFECT_UNVERIFIED");
                string phase=err.Code=="EFFECT_UNVERIFIED"?"unknown":"failed";
                Wire.Publish(path,new {requestHash=hash,phase=phase,ok=false,code=err.Code,result=Metadata(op,err.Result),at=Wire.Now},true);
                throw err;
            }
            bool dispatched=op=="job.start" || (op=="desktop.act" && !Wire.Flag(Wire.Parse(Wire.Json(result)),"verified"));
            Wire.Publish(path,new {requestHash=hash,phase=dispatched?"dispatched":"verified",ok=true,result=Metadata(op,result),at=Wire.Now},true);
            return result;
        }
        internal object Handle(Map req,string client,bool admin) {
            string id="";
            try {
                id=Wire.Id(req,"id");
                CheckRequest(req);
                string op=Wire.Text(req,"op"),sid=Wire.Id(req,"sessionId");
                long until=Wire.Num(req,"expiresAt",long.MaxValue);
                Map args=Wire.Object(req,"args");
                bool file=op=="files"||op.StartsWith("file.",StringComparison.Ordinal);
                bool interactive=op=="gui"||op.StartsWith("gui.",StringComparison.Ordinal)||Desktop.Supports(op);
                var quota=file ? transfers : interactive ? desktop : op=="command" ? processes : control;
                Wire.Require(quota.Wait(0),"BUSY");
                try {
                    if(op=="connect") return Wire.Reply(id,Connect(client,admin,sid));
                    string liveOwner;
                    lock(sessions) {
                        Session session;
                        Wire.Require(sessions.TryGetValue(sid,out session)&&session.Client==client&&session.Expires>Wire.Now,"SESSION_EXPIRED");
                        if(op=="disconnect") {
                            sessions.Remove(sid);
                            return Wire.Reply(id,new {disconnected=true});
                        }
                        session.Expires=Wire.Now+900000;
                        liveOwner=session.LiveOwner;
                    }
                    string owner=Wire.Key(client+"\n"+sid);
                    if (op=="operation") {
                        string path=Path.Combine(receipts,Token(owner,Wire.Id(args,"operationId"))+".json");
                        Wire.Require(File.Exists(path),"OPERATION_NOT_FOUND");
                        Map data=Wire.Load(path);
                        data.Remove("requestHash");
                        return Wire.Reply(id,data);
                    }
                    Wire.Require(!admin || op=="bridge.maintenance","WRONG_ROLE");
                    lock(modeGate) {
                        Wire.Require(!Paused,"MAINTENANCE");
                        active++;
                    }
                    try {
                        bool change=op=="command"||op=="file.write"||op=="file.commit"||op=="file.abort"||
                            op=="gui.launch"||op=="gui.close"||op=="desktop.act"||op=="bridge.maintenance"||op=="job.start"||op=="job.cancel";
                        return Wire.Reply(id,change ? Tracked(owner,id,op,args,until,admin,liveOwner) : Execute(owner,id,op,args,until,admin,liveOwner));
                    } finally { lock(modeGate) active--; }
                } finally { quota.Release(); }
            } catch(Rejected e) { return Wire.Failure(id,e.Code,e.Result); }
              catch(Exception) { return Wire.Failure(id,"REQUEST_FAILED"); }
        }
    }
}
