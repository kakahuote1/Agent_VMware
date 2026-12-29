using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    internal static partial class Offline {
        static Map Data(object value) { return Wire.Parse(Wire.Json(value)); }

        static void PlatformPrograms() {
            Bridge.CheckPlatform(true,new Version(6,1,7601),528049);
            Denied(()=>Bridge.CheckPlatform(false,new Version(10,0,22000),528049),"WINDOWS_7_SP1_X64_REQUIRED");
            Denied(()=>Bridge.CheckPlatform(true,new Version(6,1,7600),528049),"WINDOWS_7_SP1_X64_REQUIRED");
            Denied(()=>Bridge.CheckPlatform(true,new Version(6,1,7601),461814),"DOTNET_48_REQUIRED");
            var programs=Wire.Object(cfg,"programs");
            var choices=Data(new {path=Here,argumentSets=new[]{new[]{"fail"},new[]{"checkargv","中文 参数","引号\"","end\\","","a & b"}}});
            programs["diagnostic"]=choices;
            Bridge.ValidateOffline(cfg,Here);
            OK(Call("command",new {program="diagnostic",args=new[]{"checkargv","中文 参数","引号\"","end\\","","a & b"}}));
            Error(Call("command",new {program="diagnostic",args=new[]{"fail"}}),"COMMAND_FAILED");
            Error(Call("command",new {program="diagnostic",args=new[]{"fail","extra"}}),"PROGRAM_DENIED");
            Error(Call("command",new {program="diagnostic"}),"PROGRAM_DENIED");
            choices["args"]=new string[0];
            Denied(()=>Bridge.ValidateOffline(cfg,Here),"INVALID_ARGUMENT");
            choices.Remove("args");
            choices["argumentSets"]=new object[0];
            Denied(()=>Bridge.ValidateOffline(cfg,Here),"INVALID_ARGUMENT");
            programs.Remove("diagnostic");
            Console.WriteLine("W15 Win7 SP1 and .NET 4.8 platform gates, actual command alternatives PASS");
        }

        static Map Terminal(string id,string stateName) {
            long end=Wire.Now+5000;
            for(;;) {
                var report=OK(Call("job.status",new {operationId=id}));
                if(Wire.Text(report,"state")!="running") {
                    Assert(Wire.Text(report,"state")==stateName && Wire.Flag(report,"rootExited"),Wire.Json(report));
                    return report;
                }
                Assert(Wire.Now<end,"job did not finish");
                Thread.Sleep(25);
            }
        }
        static void BackgroundJobs() {
            var caps=Wire.Strings(OK(Call("connect",new {})),"capabilities");
            Assert(caps.Contains("job.start") && caps.Contains("job.status") && caps.Contains("job.cancel"),"job capabilities");
            Error(Call("job.start",new {program="fail",argv=new[]{"fail"},durationMs=999}),"INVALID_ARGUMENT");
            Error(Call("job.start",new {program="wait",argv=new[]{"bad"}}),"PROGRAM_DENIED");
            Error(Call("job.start",new {program="wait",argv=new[]{"wait"},args=new[]{"wait"}}),"INVALID_ARGUMENT");
            var output=new {program="output",argv=new[]{"output","中文 参数","引号\"","end\\"},maxBytes=5};
            var start=OK(Call("job.start",output,"fast"));
            Assert(Wire.Id(start,"jobId")=="fast" && Wire.Text(start,"state")=="running","job ack");
            var done=Terminal("fast","succeeded");
            Assert(Wire.Text(done,"stdout")=="中" && Wire.Flag(done,"truncated") &&
                Wire.Num(done,"stderrBytes",Int32.MaxValue)==200000 && Wire.Num(done,"exitCode",100)==0,"job drain");
            var receipt=OK(Call("operation",new {operationId="fast"}));
            Assert(!Wire.Json(receipt).Contains("stdout") && Wire.Text(receipt,"phase")=="dispatched","job receipt");
            OK(Call("job.start",new {program="fail",args=new[]{"fail"}},"badexit"));
            Assert(Wire.Num(Terminal("badexit","failed"),"exitCode",100)==7,"nonzero result");
            var wait=new {program="wait",args=new[]{"wait"},durationMs=5000};
            OK(Call("job.start",wait,"long"));
            OK(Call("job.start",wait,"long"));
            Error(Call("job.start",output,"long"),"REQUEST_CONFLICT");
            OK(Call("job.start",new {program="wait",argv=new[]{"wait"},durationMs=1000},"expired"));
            Error(Call("job.start",output),"BUSY");
            Error(Call("command",new {program="fail",args=new[]{"fail"}}),"BUSY");
            OK(Call("connect",new {},null,"client",false,"other"));
            Error(Call("job.status",new {operationId="long"},null,"client",false,"other"),"JOB_UNAVAILABLE");
            Error(Call("job.cancel",new {operationId="long"},null,"client",false,"other"),"JOB_UNAVAILABLE");
            OK(Call("connect",new {},null,"admin",true,"staff"));
            Error(Call("bridge.maintenance",new {seconds=30},null,"admin",true,"staff"),"BUSY");
            var cancel=OK(Call("job.cancel",new {operationId="long"}));
            Assert(Wire.Id(cancel,"jobId")=="long" && Wire.Text(cancel,"phase")=="cancel_requested","cancel");
            Terminal("long","cancelled");
            Assert(Wire.Flag(Terminal("expired","timed_out"),"timedOut"),"timeout");
            OK(Call("disconnect",new {}));
            OK(Call("connect",new {}));
            Error(Call("job.status",new {operationId="fast"}),"JOB_UNAVAILABLE");
            var runner=new Commands();
            runner.Begin(Wire.Object(cfg,"programs"),new Workspace(work),Data(output),"owned","test",Due);
            Assert(SpinWait.SpinUntil(()=>!runner.Active,5000),"retention fixture");
            runner.Status("owned");
            runner.Prune(Wire.Now+900001);
            Denied(()=>runner.Status("owned"),"JOB_UNAVAILABLE");
            Console.WriteLine("W18 real background process limits, session, cancellation, timeout, TTL and output PASS");
        }

        // This provider deliberately has no Win32 entry points or external process.
        // Tests exercise the production parser, revision logic, PNG encoder and queue.
        sealed class Canvas : Desktop {
            internal bool Password,Truncated,Stable,FailAfter,ChangeOnCapture;
            internal int Count;
            protected override Snapshot Read() {
                if(FailAfter && Count>0) throw new Rejected("WINDOW_NOT_ACTIVE");
                var view=new Snapshot{Width=96,Height=64,Truncated=Truncated};
                view.Nodes.Add(new Node{nodeId="n0",parentId=null,name="Test",role="Window",enabled=true,
                    bounds=new Box{x=0,y=0,width=96,height=64},Signature="hwnd1"});
                view.Nodes.Add(new Node{nodeId="n1",parentId="n0",role="Edit",name="Test field",password=Password,
                    enabled=true,focused=true,bounds=new Box{x=10,y=12,width=25,height=12},
                    Signature="internal-only-"+(Stable?0:Count)});
                return view;
            }
            protected override bool Dispatch(Desktop.Action plan,Node node,Snapshot snapshot) {
                Count++;
                return plan.Kind=="text";
            }
            protected override string Capture(Snapshot snapshot) {
                if(ChangeOnCapture) Count++;
                using(var bitmap=new Bitmap(snapshot.Width,snapshot.Height)) {
                    bitmap.SetPixel(10,10,Color.Red);
                    return Encode(bitmap);
                }
            }
            internal Map Observe() { return Data(Execute("desktop.observe",Data(new {launchId="own"}))); }
            internal string Revision {get{return Wire.HashField(Observe(),"revision");}}
            internal Map Act(Map a) {
                a["launchId"]="own";
                if(!a.ContainsKey("revision")) a["revision"]=Revision;
                return Data(Execute("desktop.act",a));
            }
        }
        static void DesktopPolicy() {
            Denied(()=>WindowDesktop.RequireContext(false,true,true),"INTERACTIVE_SESSION_REQUIRED");
            Denied(()=>WindowDesktop.RequireContext(true,false,true),"NOT_OWNED");
            Denied(()=>WindowDesktop.RequireContext(true,true,false),"WINDOW_NOT_ACTIVE");
            var view=new Canvas();
            string revision=view.Revision;
            var args=Data(new {launchId="own"});
            var result=Data(view.Execute("desktop.capture",args));
            Assert(Wire.HashField(result,"revision")==revision && Wire.Text(result,"mimeType")=="image/png","capture");
            using(var png=new MemoryStream(Convert.FromBase64String(Wire.Text(result,"base64"))))
            using(var image=new Bitmap(png))
                Assert(image.Width==96 && image.Height==64 && image.GetPixel(10,10).R==255,"PNG contents");
            Assert(!Wire.Json(view.Observe()).Contains("internal-only"),"internal identity leak");
            Denied(()=>Desktop.CheckSize(5000,1),"CAPTURE_LIMIT");
            Denied(()=>Desktop.CheckSize(4096,4096),"CAPTURE_LIMIT");
            Denied(()=>Desktop.Validate("desktop.capture",Data(new {launchId="own",fullscreen=true})),"INVALID_ARGUMENT");
            Denied(()=>view.Act(Data(new {actionType="click",x=3,y=4,nodeId="n1"})),"INVALID_ARGUMENT");
            Denied(()=>view.Act(Data(new {actionType="click",x=96,y=0})),"OUTSIDE_WINDOW");
            Denied(()=>view.Act(Data(new {actionType="click",nodeId="n9"})),"NODE_NOT_FOUND");
            Denied(()=>view.Act(Data(new {actionType="drag",x=3,y=4,toX=92,toY=64})),"OUTSIDE_WINDOW");
            Denied(()=>view.Act(Data(new {actionType="scroll",x=3,y=4,delta=1201})),"INVALID_ARGUMENT");
            Denied(()=>view.Act(Data(new {actionType="key",key="Alt+Tab"})),"INVALID_ARGUMENT");
            Denied(()=>view.Act(Data(new {actionType="text",nodeId="n1",text=new string('x',4097)})),"INVALID_ARGUMENT");
            Assert(view.Count==0,"invalid action dispatched");
            foreach(object a in new object[]{
                new {actionType="click",nodeId="n1"},new {actionType="click",x=13,y=14},
                new {actionType="key",key="Enter"},new {actionType="text",nodeId="n1",text="你好"},
                new {actionType="text",text="focused"},new {actionType="text",nodeId="n1",text=""},
                new {actionType="drag",x=0,y=0,toX=95,toY=63},
                new {actionType="scroll",x=12,y=12,delta=-120}}) {
                string before=view.Revision;
                var action=view.Act(Data(a));
                Assert(Wire.Flag(action,"verified") && Wire.Flag(action,"changed") &&
                    Wire.HashField(action,"previousRevision")==before && Wire.HashField(action,"revision")==view.Revision,"effect");
            }
            Denied(()=>view.Act(Data(new {revision,actionType="click",nodeId="n1"})),"STALE_REVISION");
            Assert(view.Count==8,"stale action dispatched");
            view.Password=true;
            Denied(()=>view.Execute("desktop.capture",args),"PASSWORD_CONTROL");
            Denied(()=>view.Act(Data(new {actionType="text",nodeId="n1",text="x"})),"PASSWORD_CONTROL");
            Denied(()=>view.Act(Data(new {actionType="key",key="Space"})),"PASSWORD_CONTROL");
            Denied(()=>view.Act(Data(new {actionType="click",x=14,y=15})),"PASSWORD_CONTROL");
            view.Password=false;
            view.Truncated=true;
            Denied(()=>view.Execute("desktop.capture",args),"TREE_INCOMPLETE");
            Denied(()=>view.Act(Data(new {actionType="key",key="Enter"})),"TREE_INCOMPLETE");
            view.Truncated=false;
            view.ChangeOnCapture=true;
            Denied(()=>view.Execute("desktop.capture",args),"STALE_REVISION");
            view.Stable=true;
            Assert(!Wire.Flag(view.Act(Data(new {actionType="key",key="Enter"})),"verified"),"unseen effect asserted");
            view=new Canvas{FailAfter=true};
            Denied(()=>view.Act(Data(new {actionType="click",x=13,y=14})),"EFFECT_UNVERIFIED");
            Console.WriteLine("W16 desktop policy, revision, actions, PNG and partial effects PASS");
        }
        static string Exchange(Canvas view,string op,Map args,string id) {
            string folder=Path.Combine(state,"gui");
            var task=Task.Run(()=>Call(op,args,id));
            string ready;
            long until=Wire.Now+5000;
            while((ready=Directory.EnumerateFiles(folder,"*.ready").FirstOrDefault())==null) {
                if(task.IsCompleted) throw new Exception(Wire.Json(task.Result));
                Assert(Wire.Now<until,"queue request missing");
                Thread.Sleep(10);
            }
            string claim=Path.ChangeExtension(ready,"claimed");
            File.Move(ready,claim);
            var record=Wire.Load(claim);
            Assert(Wire.Text(record,"op")==op && !Wire.Json(record).Contains("private-test-value"),"payload leak");
            Map input=Interactive.Open(Wire.Text(record,"payload"));
            object result=Interactive.Bounded(view,op,input,Wire.Num(record,"expiresAt",long.MaxValue));
            Wire.Publish(Path.ChangeExtension(ready,"reply"),Wire.Reply("",Interactive.Seal(result)),false);
            File.Delete(claim);
            Assert(task.Wait(3000) && Wire.Json(OK(task.Result))==Wire.Json(result),"desktop reply");
            Assert(!File.Exists(Path.ChangeExtension(ready,"reply")),"consumed reply retained");
            return Wire.Id(record,"owner");
        }
        static void QueueCleanup() {
            string folder=Directory.CreateDirectory(Path.Combine(state,"cleanup")).FullName;
            string success=Path.Combine(folder,"success.reply");
            string rejected=Path.Combine(folder,"denied.reply");
            string malformed=Path.Combine(folder,"invalid.reply");
            string claim=Path.Combine(folder,"claimed.claimed");
            Wire.Publish(success,Wire.Reply("",Interactive.Seal(new {verified=true,revision=Wire.Key("ok")})),false);
            Wire.Publish(rejected,Wire.Failure("","NOT_OWNED"),false);
            Wire.Publish(malformed,Wire.Reply("","invalid-base64!"),false);
            Wire.Publish(claim,new {},false);
            foreach(string path in new[]{success,rejected,malformed,claim})
                File.SetLastWriteTimeUtc(path,DateTime.UtcNow.AddMinutes(-10));
            // FileShare.Read allows receipt validation but denies deletion.
            using(File.Open(success,FileMode.Open,FileAccess.Read,FileShare.Read))
            using(File.Open(rejected,FileMode.Open,FileAccess.Read,FileShare.Read))
            using(File.Open(claim,FileMode.Open,FileAccess.Read,FileShare.Read)) {
                var reply=(Map)Interactive.ReadReply(success,true);
                Assert(Wire.Flag(reply,"verified")&&Wire.HashField(reply,"revision")==Wire.Key("ok"),"locked success lost");
                Denied(()=>Interactive.ReadReply(rejected,true),"NOT_OWNED");
                bool refused=false;
                try { Interactive.ReadReply(malformed,true); } catch(FormatException) { refused=true; }
                Assert(refused && File.Exists(malformed),"invalid payload was accepted or consumed");
                Interactive.Recover(folder);
                Error(Wire.Load(Path.ChangeExtension(claim,"reply")),"EFFECT_UNVERIFIED");
                Interactive.Sweep(folder);
                Assert(File.Exists(success)&&File.Exists(rejected)&&File.Exists(claim),"locked fixture was removed");
                Assert(!Directory.EnumerateFiles(folder,"*.ready").Any(),"retired claim was requeued");
            }
            Interactive.Sweep(folder);
            Assert(!File.Exists(success)&&!File.Exists(rejected)&&!File.Exists(claim),"cleanup did not recover");
            Assert(File.Exists(Path.ChangeExtension(claim,"reply")),"fresh failure lost");
        }
        static void DesktopQueue() {
            QueueCleanup();
            var apps=Data(new {
                old=new {path=Here,allowForeground=true},
                own=new {path=Here,allowForeground=true,allowDesktop=true}
            });
            cfg["apps"]=apps;
            Wire.Object(apps,"own")["allowForeground"]=false;
            Denied(()=>Bridge.ValidateOffline(cfg,Here),"FOREGROUND_APPROVAL_REQUIRED");
            Wire.Object(apps,"own")["allowForeground"]=true;
            Bridge.ValidateOffline(cfg,Here);
            Denied(()=>Interactive.RequireDesktop(apps,"old","s","s",true),"DESKTOP_DENIED");
            Denied(()=>Interactive.RequireDesktop(apps,"own","s","other",true),"NOT_OWNED");
            Denied(()=>Interactive.RequireDesktop(apps,"own","s","s",false),"NOT_OWNED");
            Interactive.RequireDesktop(apps,"own","s","s",true);
            server=new Backend(cfg);
            string marker=Path.Combine(state,"gui","agent.json");
            string catalog=Wire.Key(Wire.Json(apps));
            Wire.Publish(marker,new {instance="agent",ready=true,catalog,expiresAt=Due},true);
            var legacy=OK(Call("connect",new {}));
            Assert(Wire.Flag(legacy,"interactive") && !Wire.Flag(legacy,"capture"),"legacy capabilities");
            var args=Data(new {launchId="own"});
            Error(Call("desktop.observe",args),"INTERACTIVE_SESSION_REQUIRED");
            Wire.Publish(marker,new {instance="agent",ready=false,desktop=true,catalog,expiresAt=Due},true);
            Assert(!Wire.Flag(OK(Call("connect",new {})),"interactive"),"locked capability");
            Wire.Publish(marker,new {instance="agent",ready=true,desktop=true,catalog,expiresAt=Due},true);
            var timeout=new Interactive(state,apps);
            Denied(()=>timeout.Request("owner","expires","desktop.observe",args,Wire.Now+200),"REQUEST_EXPIRED");
            string queue=Path.GetDirectoryName(marker);
            Assert(Directory.EnumerateFiles(queue,"*.expired").Any() && !Directory.EnumerateFiles(queue,"*.ready").Any(),
                "unclaimed timeout must not be dispatched");
            var hello=OK(Call("connect",new {}));
            var caps=Wire.Strings(hello,"capabilities");
            Assert(Wire.Flag(hello,"capture") && caps.Contains("desktop.observe") && caps.Contains("desktop.capture") &&
                caps.Contains("desktop.act"),"desktop capabilities");
            var admin=OK(Call("connect",new {},null,"admin",true,"staff"));
            Assert(!Wire.Flag(admin,"capture") && !Wire.Strings(admin,"capabilities").Any(s=>s.StartsWith("desktop.")),"admin capabilities");
            Error(Call("desktop.observe",args,null,"admin",true,"staff"),"WRONG_ROLE");
            var view=new Canvas();
            string owner=Exchange(view,"desktop.observe",args,"obs");
            Assert(Exchange(view,"desktop.capture",args,"img")==owner,"ownership changed");
            var act=Data(new {launchId="own",revision=view.Revision,actionType="text",nodeId="n1",text="private-test-value"});
            Assert(Exchange(view,"desktop.act",act,"action")==owner,"ownership changed");
            OK(Call("desktop.act",act,"action"));
            act["text"]="different";
            Error(Call("desktop.act",act,"action"),"REQUEST_CONFLICT");
            var receipt=OK(Call("operation",new {operationId="action"}));
            Assert(view.Count==1 && !Wire.Json(receipt).Contains("private-test-value"),"duplicate action or receipt leak");
            OK(Call("disconnect",new {}));
            OK(Call("connect",new {}));
            Assert(Exchange(view,"desktop.observe",args,"obs")!=owner,"disconnected owner recovered");
            File.Delete(marker);
            cfg["apps"]=new Map();
            server=new Backend(cfg);
            OK(Call("connect",new {}));
            Console.WriteLine("W17 desktop capabilities, encrypted queue, session separation and receipts PASS");
        }
    }
}
