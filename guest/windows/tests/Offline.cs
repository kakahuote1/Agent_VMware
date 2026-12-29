using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    internal static partial class Offline {
        static Backend server;
        static Map cfg;
        static string work,state;
        static long Due { get { return Wire.Now+15000; } }
        static void Assert(bool ok, string note) { if (!ok) throw new Exception(note); }
        static void Denied(Action action,string code) {
            try { action(); } catch(Rejected e) { Assert(e.Code==code,"unexpected rejection "+e.Code); return; }
            throw new Exception("expected "+code);
        }
        static Map Call(string op,object args, string id=null,string client="client",bool admin=false,string sid="session",long expires=0) {
            var request=Wire.Parse(Wire.Json(new {v=3,op=op,id=id??Guid.NewGuid().ToString("N"),sessionId=sid,args=args,expiresAt=expires!=0?expires:Due}));
            return Wire.Parse(Wire.Json(server.Handle(request,client,admin)));
        }
        static Map OK(Map reply) {
            Assert(Wire.Flag(reply,"ok"),"error "+Wire.Text(reply,"code","unknown"));
            return Wire.Object(reply,"result");
        }
        static void Error(Map reply,string code) {
            Assert(!Wire.Flag(reply,"ok")&&Wire.Text(reply,"code")==code,Wire.Json(reply));
        }
        static string Here { get {return typeof(Offline).Assembly.Location;} }
        static Map Setup(string dir) {
            state=Directory.CreateDirectory(Path.Combine(dir,"state")).FullName;
            work=Directory.CreateDirectory(Path.Combine(dir,"文件 测试")).FullName;
            return Wire.Parse(Wire.Json(new {
                version=3,workspace=work,state=state,programs=new {
                    output=new {path=Here,args=new[]{"output","中文 参数","引号\"","end\\"}},
                    fail=new {path=Here,args=new[]{"fail"}},
                    wait=new {path=Here,args=new[]{"wait"}}
                },
                apps=new {},port=30443,bindAddress="192.168.40.8",allowedPeer="192.168.40.254",
                serverSha256=Wire.Key("server"),clientSha256=Wire.Key("client")
            }));
        }
        static void Identity() {
            Map hello=OK(Call("connect",new {}));
            Assert(Wire.Flag(hello,"ready") && Wire.Num(hello,"maxChunkBytes",Int32.MaxValue)==Wire.Chunk &&
                Wire.Num(hello,"maxRequestBytes",Int32.MaxValue)==Wire.MaxFrame,"bad handshake");
            string instance=Wire.Id(hello,"instanceId");
            Assert(instance.Length==32 && !Wire.Flag(hello,"interactive"),"instance or GUI capability");
            OK(Call("file.stat",new {path="workspace:/"}));
            var marker=Wire.Load(Path.Combine(state,"verified.json"));
            Assert(Wire.Text(marker,"instanceId")==instance && Wire.Num(marker,"version",3)==3 &&
                Wire.Now-Wire.Num(marker,"at",long.MaxValue)<60000,"workspace proof is stale or belongs to another listener");
            Error(Call("connect",new {},null,"stranger"),"SESSION_CONFLICT");
            Error(Call("files",new {path="workspace:/"},null,"stranger"),"SESSION_EXPIRED");
            Error(Call("gui.launch",new {app="app"},null,"client",false,"session",Wire.Now-1),"REQUEST_EXPIRED");
            Error(Call("gui.launch",new {app="app"}),"INTERACTIVE_SESSION_REQUIRED");
            Console.WriteLine("W01 W02 W04 W09 identity handshake expiry PASS");
        }
        static void Transfer() {
            string path="workspace:/中文 文件.bin";
            string actual=Path.Combine(work,"中文 文件.bin");
            string key="part";
            Error(Call("file.write",new {path=path,transferId=key,offset=0}),"INVALID_ARGUMENT");
            Error(Call("file.write",new {path=path,transferId=key,offset=0,size=0,base64="YQ=="}),"SIZE_MISMATCH");
            OK(Call("file.write",new {path=path,transferId=key,offset=0,base64=""}));
            OK(Call("file.commit",new {path=path,transferId=key,size=0,sha256=Wire.Key("")}));
            Assert(File.ReadAllBytes(actual).Length==0,"empty not written");
            byte[] bytes=new byte[Wire.Chunk];
            new Random(3).NextBytes(bytes);
            string text=Convert.ToBase64String(bytes);
            var chunk=new {path=path,transferId=key,offset=0,base64=text};
            OK(Call("file.write",chunk,"first"));
            OK(Call("file.write",chunk,"first"));
            Error(Call("file.write",new {path=path,transferId=key,offset=1,base64=""},"first"),"REQUEST_CONFLICT");
            Error(Call("file.write",chunk),"OFFSET_MISMATCH");
            Error(Call("file.write",new {path=path,transferId=key,offset=bytes.Length,base64=Convert.ToBase64String(new byte[Wire.Chunk+1])}),"CHUNK_LIMIT");
            var pending=OK(Call("file.pending",new {path=path,transferId=key}));
            Assert(Wire.HashField(pending,"sha256")==Wire.Hash(bytes),"pending");
            OK(Call("file.write",new {path=path,transferId=key,offset=bytes.Length,base64="AQ=="}));
            Error(Call("file.commit",new {path=path,transferId=key,size=1,sha256=Wire.Key("a"),overwrite=true}),"SIZE_MISMATCH");
            Error(Call("file.commit",new {path=path,transferId=key,size=bytes.Length+1,sha256=Wire.Key("a"),overwrite=true}),"DIGEST_MISMATCH");
            Error(Call("file.commit",new {path=path,transferId=key,size=bytes.Length+1,sha256=Wire.Hash(bytes.Concat(new byte[]{1}).ToArray()),expectedSha256=Wire.Key("x")}),"VERSION_CONFLICT");
            Assert(File.ReadAllBytes(actual).Length==0,"damaged original");
            bytes=bytes.Concat(new byte[]{1}).ToArray();
            OK(Call("file.commit",new {path=path,transferId=key,size=bytes.Length,sha256=Wire.Hash(bytes),expectedSha256=Wire.Key("")}));
            Assert(File.ReadAllBytes(actual).SequenceEqual(bytes),"content differs");
            var read=OK(Call("file.read",new {path=path,offset=Wire.Chunk,maxBytes=1}));
            Assert(Wire.Text(read,"base64")=="AQ==" && Wire.Flag(read,"eof"),"last byte");
            File.WriteAllText(Path.Combine(work,"b.txt"),"hello");
            Assert(Wire.Num(OK(Call("files",new {path="workspace:/",limit=1})),"nextCursor",10)==1,"cursor");
            foreach (string bad in new[]{"../x","a/../b","x:stream","a.","NUL","x\\..\\y",".avm-stage","aux.txt"}) {
                Error(Call("file.read",new {path="workspace:/"+bad}),"UNSAFE_PATH");
            }
            Console.WriteLine("W04 W05 W06 W07 chunk commit empty conflicts cursor PASS");
        }
        static void Processes() {
            var result=OK(Call("command",new {program="output",args=new[]{"output","中文 参数","引号\"","end\\"},maxBytes=5},"cmd"));
            Assert(Wire.Text(result,"stdout")=="中" && Wire.Flag(result,"truncated") && Wire.Num(result,"stderrBytes",Int32.MaxValue)==200000,"output");
            var error=Call("command",new {program="fail",args=new[]{"fail"}});
            Error(error,"COMMAND_FAILED");
            Assert(Wire.Num(Wire.Object(error,"result"),"exitCode",100)==7,"exitCode");
            Error(Call("command",new {program="output",args=new[]{"unknown"}}),"PROGRAM_DENIED");
            Error(Call("command",new {program="wait",args=new[]{"wait"}},null,"client",false,"session",Wire.Now+1200),"EFFECT_UNVERIFIED");
            var receipt=OK(Call("operation",new {operationId="cmd"}));
            Assert(!Wire.Object(receipt,"result").ContainsKey("stdout"),"receipt leaked");
            Assert(Commands.GetEncoding("gbk").GetString(new byte[]{0xd6,0xd0})=="中","encoding");
            Console.WriteLine("W03 W07 W14 bounded drain Unicode quoted arguments exit deadline PASS");
        }
        static void GUI() {
            Assert(Interactive.Same(4,5,"C:\\x",7,4,5,"c:\\X",7),"ownership");
            Assert(!Interactive.Same(4,5,"C:\\x",7,4,6,"C:\\x",7),"pid reuse");
            Assert(!Interactive.Same(4,5,"C:\\x",7,4,5,"C:\\x",1),"wrong session");
            Assert(!Interactive.Same(4,5,"C:\\x",7,4,5,"C:\\y",7),"image change");
            string folder=Path.Combine(state,"gui");
            Wire.Publish(Path.Combine(folder,"crashed.claimed"),new {},false);
            Interactive.Recover(folder);
            Error(Wire.Load(Path.Combine(folder,"crashed.reply")),"EFFECT_UNVERIFIED");
            Interactive.Recover(folder);
            Console.WriteLine("W08 W09 GUI identity crash recovery PASS");
        }
        static void AppArguments() {
            var apps=Wire.Parse(Wire.Json(new {
                viewer=new {path=Here,allowForeground=true,args=new[]{"checkargv","中文 参数","引号\"","end\\","","a & b"}},
                plain=new {path=Here,allowForeground=true},
                denied=new {path=Here,allowForeground=false,args=new[]{"unapproved"}}
            }));
            cfg["apps"]=apps;
            Bridge.ValidateOffline(cfg,Here);
            var info=Interactive.StartInfo(apps,"viewer");
            Assert(!info.UseShellExecute && info.FileName==Here &&
                   info.WorkingDirectory==Path.GetDirectoryName(Here),"unsafe application dispatch");
            // Only start this test program. No GUI, shell, listener or desktop input.
            info.CreateNoWindow=true;
            using(var child=System.Diagnostics.Process.Start(info)) {
                Assert(child.WaitForExit(5000) && child.ExitCode==0,"configured application arguments changed");
            }
            Assert(Interactive.StartInfo(apps,"plain").Arguments=="","empty application arguments");
            Denied(()=>Interactive.StartInfo(apps,"unknown"),"PROGRAM_DENIED");
            Denied(()=>Interactive.StartInfo(apps,"denied"),"FOREGROUND_APPROVAL_REQUIRED");
            var gui=new Interactive(state,apps);
            string marker=Path.Combine(state,"gui","agent.json");
            Wire.Publish(marker,new {instance="agent",ready=true,expiresAt=Due,catalog=Wire.Key(Wire.Json(apps))},true);
            Assert(gui.Ready,"matching interactive configuration");
            Denied(()=>gui.Request("owner","x","gui.launch",Wire.Parse(Wire.Json(new {app="viewer",args=new[]{"unexpected"}})),Due),"INVALID_ARGUMENT");
            Wire.Publish(marker,new {instance="agent",ready=true,expiresAt=Due,catalog="wrong"},true);
            Assert(!gui.Ready,"configuration mismatch must block interaction");
            Denied(()=>gui.Request("owner","x","gui.launch",Wire.Parse("{\"app\":\"viewer\"}"),Due),"INTERACTIVE_SESSION_REQUIRED");
            File.Delete(marker);
            apps["bad alias"]=apps["plain"];
            Denied(()=>Bridge.ValidateOffline(cfg,Here),"INVALID_ARGUMENT");
            cfg["apps"]=new Map();
            Console.WriteLine("W08 W09 GUI fixed arguments authorization and configuration binding PASS");
        }
        static void Configuration() {
            Bridge.ValidateOffline(cfg,Here);
            cfg["adminSha256"]=cfg["serverSha256"];
            Denied(()=>Bridge.ValidateOffline(cfg,Here),"PIN_CONFLICT");
            cfg.Remove("adminSha256");
            cfg["allowedPeer"]="0.0.0.0";
            Denied(()=>Bridge.ValidateOffline(cfg,Here),"PRIVATE_ADDRESS_REQUIRED");
            cfg["allowedPeer"]="192.168.40.254";
            var invalid=new MemoryStream(new byte[]{0,16,0,1});
            Denied(()=>Wire.Read(invalid),"FRAME_LIMIT");
            Denied(()=>Wire.Read(new MemoryStream(new byte[]{0,0,0,2,1})),"SHORT_FRAME");
            Error(Call("bridge.maintenance",new {seconds=60}),"ADMIN_REQUIRED");
            OK(Call("connect",new {},null,"admin",true,"staff"));
            Error(Call("files",new {path="workspace:/"},null,"admin",true,"staff"),"WRONG_ROLE");
            OK(Call("bridge.maintenance",new {seconds=60},null,"admin",true,"staff"));
            Error(Call("files",new {path="workspace:/"}),"MAINTENANCE");
            server=new Backend(cfg);
            Assert(server.Paused,"maintenance lost after restart");
            Assert(!Wire.Flag(OK(Call("connect",new {})),"ready"),"ready during maintenance");
            Console.WriteLine("W10 W11 W12 maintenance roles preflight PASS");
        }
        static int Main(string[] args) {
            Console.OutputEncoding=new UTF8Encoding(false);
            if(args[0]=="checkargv") return args.SequenceEqual(new[]{"checkargv","中文 参数","引号\"","end\\","","a & b"}) ? 0 : 8;
            if(args[0]=="output") {
                if(!args.SequenceEqual(new[]{"output","中文 参数","引号\"","end\\"})) return 8;
                Console.Write("中文"+new string('x',200000));
                Console.Error.Write(new string('y',200000));
                return 0;
            }
            if(args[0]=="fail") return 7;
            if(args[0]=="wait") {Thread.Sleep(12000);return 0;}
            cfg=Setup(args[1]);
            if (args[0]=="loopback") {
                cfg["clientSha256"]=args[3];
                Bridge.Loopback(cfg,args[2]);
                return 0;
            }
            try {
                server=new Backend(cfg);
                Identity(); Transfer(); Processes(); GUI(); AppArguments();
                PlatformPrograms(); BackgroundJobs(); DesktopPolicy(); DesktopQueue(); ClassicEditPolicy(); Configuration();
                return 0;
            } catch(Exception e) {
                Console.Error.WriteLine(e.ToString());
                return 1;
            }
        }
    }
}
