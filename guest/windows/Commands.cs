using System;
using System.Collections;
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
                lock(Prefix) {
                    int keep=Math.Min(n,Limit-(int)Prefix.Length);
                    if(keep>0) Prefix.Write(block,0,keep);
                    Count+=n;
                }
            }
        }
        internal string Text(Encoding encoding) {
            long count;
            return Text(encoding,true,out count);
        }
        internal string Text(Encoding encoding,bool complete,out long count) {
            byte[] bytes;
            lock(Prefix) { bytes=Prefix.ToArray(); count=Count; }
            char[] chars=new char[encoding.GetMaxCharCount(bytes.Length)];
            int n=encoding.GetDecoder().GetChars(bytes,0,bytes.Length,chars,0,complete && count<=Limit);
            return new string(chars,0,n).TrimStart('\uFEFF');
        }
    }
    internal sealed partial class Commands {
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
        // Each alternative is a complete argument vector, never a prefix or pattern.
        static List<string[]> Alternatives(Map item) {
            var result=new List<string[]>();
            if(!item.ContainsKey("argumentSets")) result.Add(Wire.Strings(item,"args"));
            else {
                var sets=item["argumentSets"] as IList;
                Wire.Require(!item.ContainsKey("args")&&sets!=null&&sets.Count>0&&sets.Count<=32);
                foreach(object value in sets) result.Add(Wire.Strings(new Map{{"args",value}},"args"));
            }
            return result;
        }
        internal static string CheckedPath(Map item) {
            Alternatives(item);
            string path=Wire.Text(item,"path");
            Wire.Require(path.Length>3 && path[1]==':' && path[2]=='\\' &&
                         Path.GetFullPath(path)==path && path.EndsWith(".exe",StringComparison.OrdinalIgnoreCase)
                         && File.Exists(path),"PROGRAM_INVALID");
            Workspace.CheckAncestors(path);
            return path;
        }
        internal static string Resolve(Map allowed,string app,string[] args) {
            foreach (var kv in allowed) {
                Map item = Wire.Object(allowed,kv.Key);
                string path = Wire.Text(item,"path");
                if (kv.Key!=app && !String.Equals(path,app,StringComparison.OrdinalIgnoreCase)) continue;
                if (!Alternatives(item).Any(choice=>choice.SequenceEqual(args))) continue;
                return CheckedPath(item);
            }
            throw new Rejected("PROGRAM_DENIED");
        }
        internal bool Active {get{lock(jobs) return jobs.Count!=0;}}
        void Start(string token,Process p,long until) {
            lock (jobs) {
                Wire.Require(jobs.Count<2,"BUSY");
                Wire.Require(!jobs.ContainsKey(token),"REQUEST_CONFLICT");
                Wire.Budget(until);
                Wire.Require(p.Start(),"START_FAILED");
                jobs.Add(token,p);
            }
        }
        static ProcessStartInfo Prepare(Map allowed,Workspace workspace,Map a) {
            Wire.Require(!a.ContainsKey("argv")||!a.ContainsKey("args"));
            string[] args=Wire.Strings(a,a.ContainsKey("argv")?"argv":"args");
            string exe=Resolve(allowed,Wire.Text(a,"program"),args);
            string cwd=workspace.Resolve(Wire.Text(a,"cwd","workspace:/"),true);
            return new ProcessStartInfo(exe,String.Join(" ",args.Select(Quote))) {
                UseShellExecute=false, CreateNoWindow=true, WorkingDirectory=cwd,
                RedirectStandardOutput=true, RedirectStandardError=true, RedirectStandardInput=true
            };
        }
        internal object Run(Map allowed, Workspace workspace, Map a, string token, long until) {
            string name=Wire.Text(a,"encoding","utf-8");
            Encoding encoding=GetEncoding(name);
            int limit=(int)Wire.Num(a,"maxBytes",65536,65536);
            var output=new Preview(limit);
            var errors=new Preview(limit);
            using (var p = new Process { StartInfo=Prepare(allowed,workspace,a) }) {
                Start(token,p,until);
                try {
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
