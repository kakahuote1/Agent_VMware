using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    // Desktop payloads and responses are protected for the dedicated CurrentUser.
    // Only the explicitly started interactive companion can own window handles.
    internal sealed class Interactive {
        readonly string folder;
        readonly string heartbeat;
        readonly string catalog;
        readonly Map allow;
        readonly bool desktopEnabled;
        readonly Dictionary<string,Launch> owned = new Dictionary<string,Launch>();
        readonly string instance = Guid.NewGuid().ToString("N");
        internal Interactive(string state,Map apps) {
            folder=Path.Combine(state,"gui");
            Directory.CreateDirectory(folder);
            Workspace.CheckAncestors(folder);
            heartbeat=Path.Combine(folder,"agent.json");
            allow=apps;
            desktopEnabled=apps.Keys.Any(key=>Wire.Flag(Wire.Object(apps,key),"allowForeground") &&
                Wire.Flag(Wire.Object(apps,key),"allowDesktop"));
            catalog=Wire.Key(Wire.Json(apps));
        }
        [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr desktop,int index,StringBuilder name,int count,out uint needed);
        [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] static extern bool IsProcessDPIAware();
        [DllImport("wtsapi32.dll")] static extern bool WTSQuerySessionInformation(IntPtr server,int session,int kind,out IntPtr buffer,out int size);
        [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
        internal static bool Unlocked() {
            int session;
            using(var process=Process.GetCurrentProcess()) session=process.SessionId;
            if (!Environment.UserInteractive || session==0) return false;
            IntPtr info;
            int size;
            if(!WTSQuerySessionInformation(IntPtr.Zero,session,8,out info,out size)) return false;
            try { if(size<4 || Marshal.ReadInt32(info)!=0) return false; } // WTSActive
            finally { WTSFreeMemory(info); }
            IntPtr desktop=OpenInputDesktop(0,false,1);
            if (desktop==IntPtr.Zero) return false;
            try {
                uint needed;
                var name=new StringBuilder(256);
                return GetUserObjectInformation(desktop,2,name,512,out needed) &&
                       String.Equals(name.ToString(),"Default",StringComparison.OrdinalIgnoreCase);
            } finally { CloseDesktop(desktop); }
        }
        string ActiveAgent(bool desktop=false) {
            if (!File.Exists(heartbeat)) return null;
            var h=Wire.Load(heartbeat);
            return Wire.Flag(h,"ready") && Wire.Num(h,"expiresAt",long.MaxValue)>Wire.Now &&
                (!desktop || (desktopEnabled && Wire.Flag(h,"desktop"))) &&
                Wire.Text(h,"catalog","")==catalog ?
                Wire.Id(h,"instance") : null;
        }
        internal static string Seal(object value) {
            byte[] data=Wire.Utf8.GetBytes(Wire.Json(value));
            return Convert.ToBase64String(ProtectedData.Protect(data,null,DataProtectionScope.CurrentUser));
        }
        internal static Map Open(string value) {
            byte[] data=ProtectedData.Unprotect(Convert.FromBase64String(value),null,DataProtectionScope.CurrentUser);
            return Wire.Parse(Wire.Utf8.GetString(data));
        }
        // Select the guest's fixed application entry. The requester supplies only an alias.
        internal static ProcessStartInfo StartInfo(Map apps,string app) {
            Wire.Require(apps.ContainsKey(app),"PROGRAM_DENIED");
            Map entry=Wire.Object(apps,app);
            Wire.Require(Wire.Flag(entry,"allowForeground"),"FOREGROUND_APPROVAL_REQUIRED");
            string[] args=Wire.Strings(entry,"args");
            string path=Commands.Resolve(apps,app,args);
            return new ProcessStartInfo(path,String.Join(" ",args.Select(Commands.Quote))) {
                UseShellExecute=false,WorkingDirectory=Path.GetDirectoryName(path)
            };
        }
        internal bool Ready { get { return allow.Count>0 && ActiveAgent()!=null; } }
        internal bool DesktopReady { get { return ActiveAgent(true)!=null; } }
        // Cleanup has no effect on the validated outcome. A sharing violation
        // can leave a file behind until a later sweep, never a new dispatch.
        static void Retire(string path) {
            try { File.Delete(path); }
            catch(IOException) {}
            catch(UnauthorizedAccessException) {}
        }
        internal static object ReadReply(string path,bool desktop) {
            var record=Wire.Load(path);
            if(!Wire.Flag(record,"ok")) {
                string code=Wire.Id(record,"code");
                Retire(path);
                throw new Rejected(code);
            }
            object result=desktop?Open(Wire.Text(record,"result")):record["result"];
            Retire(path);
            return result;
        }
        internal static void Sweep(string folder) {
            // Only the single companion calls this, between dispatches, after
            // Recover. A remaining claim is never turned back into a ready file.
            DateTime cutoff=DateTime.UtcNow.AddMinutes(-5);
            try {
                foreach(string file in Directory.EnumerateFiles(folder)) {
                    if(!(file.EndsWith(".reply")||file.EndsWith(".expired")||file.EndsWith(".claimed"))) continue;
                    try { if(File.GetLastWriteTimeUtc(file)<cutoff) Retire(file); }
                    catch(IOException) {}
                    catch(UnauthorizedAccessException) {}
                }
            } catch(IOException) {}
              catch(UnauthorizedAccessException) {}
        }
        internal object Request(string owner, string id,string op,Map args,long until) {
            bool desktop=Desktop.Supports(op);
            string agent=ActiveAgent(desktop);
            Wire.Require(agent!=null && allow.Count>0,"INTERACTIVE_SESSION_REQUIRED");
            if(desktop) Desktop.Validate(op,args);
            string app = op=="gui.launch"?Wire.Id(args,"app"):"";
            if(op=="gui.launch") {
                Wire.Require(args.Count==1);
                StartInfo(allow,app);
            }
            string launchId = op=="gui.close"||desktop||args.ContainsKey("launchId")?Wire.Id(args,"launchId"):"";
            if(op=="gui.close") Wire.Require(args.Count==1);
            if(op=="gui") Wire.Require(args.Count==(launchId==""?0:1));
            // A read with a reused request id must not consume an old observation.
            string prefix=Path.Combine(folder,Wire.Key(owner+"\n"+id+"\n"+Guid.NewGuid().ToString("N")));
            string payload=desktop?Seal(args):"";
            Wire.Budget(until);
            Wire.Publish(prefix+".ready",new {agent,op,owner,app,launchId,payload,expiresAt=until},false);
            while(Wire.Now < until) {
                if(File.Exists(prefix+".reply")) return ReadReply(prefix+".reply",desktop);
                Thread.Sleep(40);
            }
            try { File.Move(prefix+".ready",prefix+".expired"); }
            catch(IOException) { throw new Rejected("EFFECT_UNVERIFIED"); }
            throw new Rejected("REQUEST_EXPIRED");
        }
        internal static bool Same(int pid,long time,string path,int session,int actualPid,long actualTime,string actualPath,int actualSession) {
            return pid==actualPid && time==actualTime && session==actualSession &&
                   String.Equals(path,actualPath,StringComparison.OrdinalIgnoreCase);
        }
        sealed class Launch {
            internal string Owner,Path,App;
            internal long Created;
            internal int Pid,Session;
            internal Process Child;
            internal IntPtr Window;
            internal bool Valid() {
                if(Child.HasExited) return false;
                Child.Refresh();
                using(var current=Process.GetCurrentProcess())
                    return Same(Pid,Created,Path,Session,Child.Id,Child.StartTime.ToUniversalTime().Ticks,Child.MainModule.FileName,Child.SessionId)
                           && Session==current.SessionId;
            }
        }
        // UIA and PrintWindow may block inside third-party software. On timeout
        // exit this companion, abandoning the claim instead of reusing a hung worker.
        sealed class Stalled : Exception {}
        internal static object Bounded(Desktop desktop,string op,Map args,long until) {
            object result=null;
            Exception error=null;
            var thread=new Thread(()=>{
                try { result=desktop.Execute(op,args); }
                catch(Exception e) { error=e; }
            }) {IsBackground=true};
            thread.SetApartmentState(ApartmentState.MTA);
            int budget=Wire.Budget(until);
            thread.Start();
            if(!thread.Join(budget)) throw new Stalled();
            if(error!=null) throw error;
            return result;
        }
        internal static void RequireDesktop(Map apps,string app,string expectedOwner,string owner,bool valid) {
            Wire.Require(owner==expectedOwner && valid,"NOT_OWNED");
            Map entry=Wire.Object(apps,app);
            Wire.Require(Wire.Flag(entry,"allowForeground") && Wire.Flag(entry,"allowDesktop"),"DESKTOP_DENIED");
        }
        object Execute(Map q) {
            long until=Wire.Num(q,"expiresAt",long.MaxValue);
            Wire.Budget(until);
            Wire.Require(Wire.Id(q,"agent")==instance && Unlocked(),"INTERACTIVE_SESSION_REQUIRED");
            string op=Wire.Text(q,"op"), owner=Wire.Id(q,"owner");
            if(op=="gui") {
                string selected=Wire.Text(q,"launchId","",true);
                var status=new List<object>();
                var stale=new List<string>();
                foreach(var pair in owned) {
                    Launch l=pair.Value;
                    if(!l.Valid()) stale.Add(pair.Key);
                    else if (l.Owner==owner && (selected==""||selected==pair.Key))
                        status.Add(new {launchId=pair.Key,pid=l.Pid,session=l.Session,hasWindow=l.Child.MainWindowHandle==l.Window,
                            desktop=Wire.Flag(Wire.Object(allow,l.App),"allowDesktop")});
                }
                foreach (string key in stale) { owned[key].Child.Dispose(); owned.Remove(key); }
                return new {interactive=true,launches=status};
            }
            if(Desktop.Supports(op)) {
                string key=Wire.Id(q,"launchId");
                Launch l;
                Wire.Require(owned.TryGetValue(key,out l),"NOT_OWNED");
                RequireDesktop(allow,l.App,l.Owner,owner,l.Valid());
                Map args=Open(Wire.Text(q,"payload"));
                Wire.Require(Wire.Id(args,"launchId")==key,"NOT_OWNED");
                var desktop=new WindowDesktop(l.Window,l.Pid,()=>l.Valid() && l.Child.MainWindowHandle==l.Window,until);
                return Seal(Bounded(desktop,op,args,until));
            }
            if(op=="gui.close") {
                string key=Wire.Id(q,"launchId");
                Launch l;
                Wire.Require(owned.TryGetValue(key,out l)&&l.Owner==owner&&l.Valid(),"NOT_OWNED");
                uint pid;
                IntPtr window=l.Child.MainWindowHandle;
                Wire.Require(window==l.Window && window!=IntPtr.Zero && GetWindowThreadProcessId(window,out pid)!=0 && pid==l.Pid,"NOT_OWNED");
                Wire.Budget(until);
                Wire.Require(l.Valid() && l.Child.CloseMainWindow(),"CLOSE_DECLINED");
                Wire.Require(l.Child.WaitForExit(Math.Min(2500,Wire.Budget(until))),"CLOSE_PENDING");
                owned.Remove(key);
                l.Child.Dispose();
                return new {closed=true,launchId=key};
            }
            Wire.Require(op=="gui.launch","UNSUPPORTED");
            string app=Wire.Id(q,"app");
            var start=StartInfo(allow,app);
            Wire.Budget(until);
            Process p=Process.Start(start);
            try {
                Wire.Require(p!=null && p.Handle!=IntPtr.Zero,"LAUNCH_FAILED");
                var l=new Launch {Owner=owner,App=app,Child=p,Created=p.StartTime.ToUniversalTime().Ticks,Session=p.SessionId,Pid=p.Id,Path=start.FileName};
                while (!p.HasExited && p.MainWindowHandle==IntPtr.Zero && Wire.Now+100<until) {
                    Thread.Sleep(40);
                    p.Refresh();
                }
                uint pid;
                // A disappearing launcher cannot prove that an existing window handled
                // the request. Never claim launch success or acquire a close right.
                if(p.HasExited) throw new Rejected("EFFECT_UNVERIFIED",new {owned=false});
                Wire.Require(l.Valid() && p.MainWindowHandle!=IntPtr.Zero && GetWindowThreadProcessId(p.MainWindowHandle,out pid)!=0 && pid==l.Pid,"EFFECT_UNVERIFIED");
                l.Window=p.MainWindowHandle;
                string handle=Guid.NewGuid().ToString("N");
                owned.Add(handle,l);
                p=null;
                return new {launchId=handle,pid=l.Pid,owned=true};
            } finally { if (p!=null) p.Dispose(); }
        }
        internal static void Recover(string folder) {
            // Never repeat an action after loss of the interactive process.
            foreach(string claim in Directory.EnumerateFiles(folder,"*.claimed")) {
                string reply=Path.ChangeExtension(claim,"reply");
                if(!File.Exists(reply)) Wire.Publish(reply,Wire.Failure("","EFFECT_UNVERIFIED"),false);
                Retire(claim);
            }
        }
        internal void Run() {
            Wire.Require(allow.Count>0 && Unlocked(),"INTERACTIVE_SESSION_REQUIRED");
            if(desktopEnabled) Wire.Require(IsProcessDPIAware()||SetProcessDPIAware(),"DPI_UNAVAILABLE");
            using (var gate=new FileStream(Path.Combine(folder,"interactive.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None)) {
                Recover(folder);
                long refresh=0;
                for (;;) {
                    if (Wire.Now>=refresh) {
                        Wire.Publish(heartbeat,new {instance,ready=Unlocked(),desktop=desktopEnabled,expiresAt=Wire.Now+4000,catalog},true);
                        refresh=Wire.Now+1000;
                        Sweep(folder);
                    }
                    foreach(string source in Directory.EnumerateFiles(folder,"*.ready")) {
                        string claim=Path.ChangeExtension(source,"claimed");
                        string reply=Path.ChangeExtension(source,"reply");
                        try { File.Move(source,claim); } catch(IOException) { continue; }
                        if(!File.Exists(reply)) {
                            object result;
                            try { result=Wire.Reply("",Execute(Wire.Load(claim))); }
                            catch(Stalled) { throw new Rejected("COMPANION_TIMED_OUT"); }
                            catch(Rejected e) { result=Wire.Failure("",e.Code); }
                            catch(Exception) { result=Wire.Failure("","EFFECT_UNVERIFIED"); }
                            Wire.Publish(reply,result,false);
                        }
                        Retire(claim);
                    }
                    Thread.Sleep(100);
                }
            }
        }
    }
}
