using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    // The queue stores opaque operation IDs and configured application names only.
    // Only the explicitly started interactive companion can own window handles.
    internal sealed class Interactive {
        readonly string folder;
        readonly string heartbeat;
        readonly string catalog;
        readonly Map allow;
        readonly Dictionary<string,Launch> owned = new Dictionary<string,Launch>();
        readonly string instance = Guid.NewGuid().ToString("N");
        internal Interactive(string state,Map apps) {
            folder=Path.Combine(state,"gui");
            Directory.CreateDirectory(folder);
            Workspace.CheckAncestors(folder);
            heartbeat=Path.Combine(folder,"agent.json");
            allow=apps;
            catalog=Wire.Key(Wire.Json(apps));
        }
        [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr desktop,int index,StringBuilder name,int count,out uint needed);
        [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
        internal static bool Unlocked() {
            if (!Environment.UserInteractive || Process.GetCurrentProcess().SessionId==0) return false;
            IntPtr desktop=OpenInputDesktop(0,false,1);
            if (desktop==IntPtr.Zero) return false;
            try {
                uint needed;
                var name=new StringBuilder(256);
                return GetUserObjectInformation(desktop,2,name,512,out needed) &&
                       String.Equals(name.ToString(),"Default",StringComparison.OrdinalIgnoreCase);
            } finally { CloseDesktop(desktop); }
        }
        string ActiveAgent() {
            if (!File.Exists(heartbeat)) return null;
            var h=Wire.Load(heartbeat);
            return Wire.Flag(h,"ready") && Wire.Num(h,"expiresAt",long.MaxValue)>Wire.Now &&
                Wire.Text(h,"catalog","")==catalog ?
                Wire.Id(h,"instance") : null;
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
        internal object Request(string owner, string id,string op,Map args,long until) {
            string agent=ActiveAgent();
            Wire.Require(agent!=null && allow.Count>0,"INTERACTIVE_SESSION_REQUIRED");
            string app = op=="gui.launch"?Wire.Id(args,"app"):"";
            if(op=="gui.launch") {
                Wire.Require(args.Count==1);
                StartInfo(allow,app);
            }
            string launchId = op=="gui.close"?Wire.Id(args,"launchId"):"";
            string prefix=Path.Combine(folder,Wire.Key(owner+"\n"+id));
            Wire.Budget(until);
            Wire.Publish(prefix+".ready",new {agent=agent,op=op,owner=owner,app=app,launchId=launchId,expiresAt=until},false);
            while(Wire.Now < until) {
                if(File.Exists(prefix+".reply")) {
                    var record=Wire.Load(prefix+".reply");
                    if(!Wire.Flag(record,"ok")) throw new Rejected(Wire.Id(record,"code"));
                    return record["result"];
                }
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
            internal string Owner,Path;
            internal long Created;
            internal int Pid,Session;
            internal Process Child;
            internal bool Valid() {
                if(Child.HasExited) return false;
                Child.Refresh();
                return Same(Pid,Created,Path,Session,Child.Id,Child.StartTime.ToUniversalTime().Ticks,Child.MainModule.FileName,Child.SessionId)
                       && Session==Process.GetCurrentProcess().SessionId;
            }
        }
        object Execute(Map q) {
            long until=Wire.Num(q,"expiresAt",long.MaxValue);
            Wire.Budget(until);
            Wire.Require(Wire.Id(q,"agent")==instance && Unlocked(),"INTERACTIVE_SESSION_REQUIRED");
            string op=Wire.Text(q,"op"), owner=Wire.Id(q,"owner");
            if(op=="gui") {
                var status=new List<object>();
                var stale=new List<string>();
                foreach(var pair in owned) {
                    Launch l=pair.Value;
                    if(!l.Valid()) stale.Add(pair.Key);
                    else if (l.Owner==owner) status.Add(new {launchId=pair.Key,pid=l.Pid,session=l.Session,hasWindow=l.Child.MainWindowHandle!=IntPtr.Zero});
                }
                foreach (string key in stale) { owned[key].Child.Dispose(); owned.Remove(key); }
                return new {interactive=true,launches=status};
            }
            if(op=="gui.close") {
                string key=Wire.Id(q,"launchId");
                Launch l;
                Wire.Require(owned.TryGetValue(key,out l)&&l.Owner==owner&&l.Valid(),"NOT_OWNED");
                uint pid;
                IntPtr window=l.Child.MainWindowHandle;
                Wire.Require(window!=IntPtr.Zero && GetWindowThreadProcessId(window,out pid)!=0 && pid==l.Pid,"NOT_OWNED");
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
                var l=new Launch {Owner=owner,Child=p,Created=p.StartTime.ToUniversalTime().Ticks,Session=p.SessionId,Pid=p.Id,Path=start.FileName};
                while (!p.HasExited && p.MainWindowHandle==IntPtr.Zero && Wire.Now+100<until) {
                    Thread.Sleep(40);
                    p.Refresh();
                }
                uint pid;
                // A disappearing launcher cannot prove that an existing window handled
                // the request. Never claim launch success or acquire a close right.
                if(p.HasExited) throw new Rejected("EFFECT_UNVERIFIED",new {owned=false});
                Wire.Require(l.Valid() && p.MainWindowHandle!=IntPtr.Zero && GetWindowThreadProcessId(p.MainWindowHandle,out pid)!=0 && pid==l.Pid,"EFFECT_UNVERIFIED");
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
                File.Delete(claim);
            }
        }
        internal void Run() {
            Wire.Require(allow.Count>0 && Unlocked(),"INTERACTIVE_SESSION_REQUIRED");
            using (var gate=new FileStream(Path.Combine(folder,"interactive.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None)) {
                Recover(folder);
                long refresh=0;
                for (;;) {
                    if (Wire.Now>=refresh) {
                        Wire.Publish(heartbeat,new {instance=instance,ready=Unlocked(),expiresAt=Wire.Now+4000,catalog=catalog},true);
                        refresh=Wire.Now+1000;
                        foreach(string file in Directory.EnumerateFiles(folder))
                            if((file.EndsWith(".reply")||file.EndsWith(".expired")) &&
                               File.GetLastWriteTimeUtc(file)<DateTime.UtcNow.AddDays(-1)) File.Delete(file);
                    }
                    foreach(string source in Directory.EnumerateFiles(folder,"*.ready")) {
                        string claim=Path.ChangeExtension(source,"claimed");
                        string reply=Path.ChangeExtension(source,"reply");
                        try { File.Move(source,claim); } catch(IOException) { continue; }
                        if(!File.Exists(reply)) {
                            object result;
                            try { result=Wire.Reply("",Execute(Wire.Load(claim))); }
                            catch(Rejected e) { result=Wire.Failure("",e.Code); }
                            catch(Exception) { result=Wire.Failure("","EFFECT_UNVERIFIED"); }
                            Wire.Publish(reply,result,false);
                        }
                        File.Delete(claim);
                    }
                    Thread.Sleep(100);
                }
            }
        }
    }
}
