using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    internal sealed class Preview {
        internal readonly int Limit;
        internal long Count;
        internal readonly MemoryStream Prefix = new MemoryStream();
        internal Preview(int size) { Limit=size; }
        internal void Drain(Stream stream) {
            byte[] block=new byte[8192];
            for(;;) {
                int n=stream.Read(block,0,block.Length);
                if(n==0) break;
                int keep=Math.Min(n,Limit-(int)Prefix.Length);
                if(keep>0) Prefix.Write(block,0,keep);
                Count+=n;
            }
        }
        internal string Text(Encoding encoding) {
            byte[] bytes=Prefix.ToArray();
            char[] chars=new char[encoding.GetMaxCharCount(bytes.Length)];
            int n=encoding.GetDecoder().GetChars(bytes,0,bytes.Length,chars,0,Count<=Limit);
            return new string(chars,0,n).TrimStart('\uFEFF');
        }
    }
    internal sealed class Commands {
        readonly Dictionary<string,Process> jobs = new Dictionary<string,Process>();
        [DllImport("kernel32.dll")] static extern uint GetOEMCP();
        internal static string Quote(string arg) {
            var s=new StringBuilder("\"");
            int slashes=0;
            foreach(char c in arg) {
                if(c=='\\') {slashes++; continue;}
                if(c=='"') {s.Append('\\',2*slashes+1);s.Append('"');}
                else {s.Append('\\',slashes);s.Append(c);}
                slashes=0;
            }
            return s.Append('\\',slashes*2).Append('"').ToString();
        }
        internal static Encoding GetEncoding(string value) {
            switch(value.ToLowerInvariant()) {
                case "utf8": case "utf-8": return Encoding.UTF8;
                case "gbk": return Encoding.GetEncoding(936);
                case "oem": return Encoding.GetEncoding((int)GetOEMCP());
                case "utf-16le": return Encoding.Unicode;
                default: throw new Rejected("ENCODING_UNSUPPORTED");
            }
        }
        internal static string Resolve(Map allowed,string app,string[] args) {
            foreach (var kv in allowed) {
                Map item = Wire.Object(allowed,kv.Key);
                string path = Wire.Text(item,"path");
                if (kv.Key!=app && !String.Equals(path,app,StringComparison.OrdinalIgnoreCase)) continue;
                if (!Wire.Strings(item,"args").SequenceEqual(args)) continue;
                Wire.Require(path.Length>3 && path[1]==':' && path[2]=='\\' &&
                             Path.GetFullPath(path)==path && path.EndsWith(".exe",StringComparison.OrdinalIgnoreCase)
                             && File.Exists(path),"PROGRAM_INVALID");
                Workspace.CheckAncestors(path);
                return path;
            }
            throw new Rejected("PROGRAM_DENIED");
        }
        internal object Cancel(string token) {
            lock (jobs) {
                Process p;
                Wire.Require(jobs.TryGetValue(token,out p) && !p.HasExited,"JOB_UNAVAILABLE");
                p.Kill();
                return new {phase="cancel_requested",rootExited=p.WaitForExit(2000),effect="unknown"};
            }
        }
        internal object Run(Map allowed, Workspace workspace, Map a, string token, long until) {
            string[] args=Wire.Strings(a,"args");
            string exe=Resolve(allowed,Wire.Text(a,"program"),args);
            string cwd=workspace.Resolve(Wire.Text(a,"cwd","workspace:/"),true);
            string name=Wire.Text(a,"encoding","utf-8");
            Encoding encoding=GetEncoding(name);
            int limit=(int)Wire.Num(a,"maxBytes",65536,65536);
            var output=new Preview(limit);
            var errors=new Preview(limit);
            var start=new ProcessStartInfo(exe,String.Join(" ",args.Select(Quote))) {
                UseShellExecute=false, CreateNoWindow=true, WorkingDirectory=cwd,
                RedirectStandardOutput=true, RedirectStandardError=true, RedirectStandardInput=true
            };
            using (var p = new Process { StartInfo=start }) {
                Wire.Budget(until);
                Wire.Require(p.Start(),"START_FAILED");
                try {
                    lock(jobs) jobs.Add(token,p);
                    p.StandardInput.Close();
                    Task stdout=Task.Factory.StartNew(()=>output.Drain(p.StandardOutput.BaseStream),TaskCreationOptions.LongRunning);
                    Task stderr=Task.Factory.StartNew(()=>errors.Drain(p.StandardError.BaseStream),TaskCreationOptions.LongRunning);
                    int left=(int)Math.Max(0,until-Wire.Now-500);
                    if (!p.WaitForExit(left)) {
                        if(!p.HasExited) p.Kill();
                        bool stopped=p.WaitForExit(250);
                        throw new Rejected("EFFECT_UNVERIFIED",new {timedOut=true,rootExited=stopped,effect="unknown"});
                    }
                    bool complete;
                    try { complete=Task.WaitAll(new Task[]{stdout,stderr}, (int)Math.Max(0,until-Wire.Now-50)); }
                    catch(AggregateException) { complete=false; }
                    if (!complete) throw new Rejected("DRAIN_INCOMPLETE",new {exitCode=p.ExitCode,drainIncomplete=true});
                    var result=new {exitCode=p.ExitCode, stdout=output.Text(encoding), stderr=errors.Text(encoding),
                        stdoutBytes=output.Count,stderrBytes=errors.Count,truncated=output.Count>limit||errors.Count>limit,
                        timedOut=false,encoding=name};
                    if (p.ExitCode!=0) throw new Rejected("COMMAND_FAILED",result);
                    return result;
                } finally {
                    lock(jobs) jobs.Remove(token);
                    try { if (!p.HasExited) p.Kill(); } catch(InvalidOperationException) {}
                }
            }
        }
    }
}
