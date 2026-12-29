using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    internal sealed partial class Commands {
        // The jobs lock covers both running roots and background status. Never
        // take it from a stream drain, which must keep reading even at the limit.
        sealed class Background {
            internal string Id,EncodingName,State="running";
            internal int Duration;
            internal int? Exit;
            internal bool Cancelled,TimedOut,Exited,Incomplete;
            internal long Completed;
            internal Preview Output,Errors;
            internal Encoding Decoder;
            internal object Status() {
                long stdoutBytes,stderrBytes;
                string stdout=Output.Text(Decoder,Completed!=0,out stdoutBytes);
                string stderr=Errors.Text(Decoder,Completed!=0,out stderrBytes);
                return new {jobId=Id,state=State,exitCode=Exit,stdout,stderr,stdoutBytes,stderrBytes,
                    truncated=stdoutBytes>Output.Limit||stderrBytes>Errors.Limit,timedOut=TimedOut,
                    rootExited=Exited,drainIncomplete=Incomplete,encoding=EncodingName,durationMs=Duration};
            }
        }
        readonly Dictionary<string,Background> reports=new Dictionary<string,Background>();
        Timer cleanup;
        internal void Prune(long now) {
            lock(jobs) {
                foreach(var key in reports.Where(kv=>kv.Value.Completed!=0 && now-kv.Value.Completed>=900000)
                        .Select(kv=>kv.Key).ToArray()) reports.Remove(key);
                if(reports.Count==0 && cleanup!=null) {cleanup.Dispose();cleanup=null;}
            }
        }
        internal object Status(string token) {
            lock(jobs) {
                Prune(Wire.Now);
                Background job;
                Wire.Require(reports.TryGetValue(token,out job),"JOB_UNAVAILABLE");
                return job.Status();
            }
        }
        internal object Cancel(string token,string id,long until) {
            lock(jobs) {
                Process p;
                Wire.Require(jobs.TryGetValue(token,out p) && !p.HasExited,"JOB_UNAVAILABLE");
                Wire.Budget(until);
                p.Kill();
                Background job;
                if(reports.TryGetValue(token,out job)) job.Cancelled=true;
                bool stopped=p.WaitForExit(Math.Min(250,Wire.Budget(until)));
                return new {jobId=id,state=stopped?"cancelled":"cancel_requested",
                    phase="cancel_requested",rootExited=stopped,effect="unknown"};
            }
        }
        internal object Begin(Map allowed,Workspace workspace,Map a,string token,string id,long until) {
            string name=Wire.Text(a,"encoding","utf-8");
            int limit=(int)Wire.Num(a,"maxBytes",65536,65536);
            int duration=(int)Wire.Num(a,"durationMs",1800000,60000);
            Wire.Require(duration>=1000 && limit>0 &&
                a.Keys.All(k=>k=="program"||k=="argv"||k=="args"||k=="cwd"||k=="encoding"||k=="maxBytes"||k=="durationMs"));
            var job=new Background{Id=id,Duration=duration,Output=new Preview(limit),Errors=new Preview(limit),
                Decoder=GetEncoding(name),EncodingName=name};
            var p=new Process{StartInfo=Prepare(allowed,workspace,a)};
            lock(jobs) {
                Prune(Wire.Now);
                try { Start(token,p,until); }
                catch { p.Dispose(); throw; }
                try {
                    var watch=Stopwatch.StartNew();
                    p.StandardInput.Close();
                    if(reports.Count>=32) {
                        string oldest=reports.Where(pair=>pair.Value.Completed!=0).OrderBy(pair=>pair.Value.Completed).First().Key;
                        reports.Remove(oldest);
                    }
                    reports.Add(token,job);
                    if(cleanup==null) cleanup=new Timer(_=>Prune(Wire.Now),null,30000,30000);
                    Task.Factory.StartNew(()=>MonitorJob(token,p,job,watch),TaskCreationOptions.LongRunning);
                } catch {
                    reports.Remove(token);
                    jobs.Remove(token);
                    try {if(!p.HasExited) p.Kill();} finally {p.Dispose();}
                    throw new Rejected("EFFECT_UNVERIFIED");
                }
            }
            return new {jobId=id,state="running",durationMs=duration,maxBytes=limit,encoding=name};
        }
        void MonitorJob(string token,Process p,Background job,Stopwatch watch) {
            bool timeout=false,exited=false,complete=false;
            int? code=null;
            try {
                Task output=Task.Factory.StartNew(()=>job.Output.Drain(p.StandardOutput.BaseStream),TaskCreationOptions.LongRunning);
                Task errors=Task.Factory.StartNew(()=>job.Errors.Drain(p.StandardError.BaseStream),TaskCreationOptions.LongRunning);
                if(!p.WaitForExit((int)Math.Max(0,job.Duration-watch.ElapsedMilliseconds))) {
                    lock(jobs) {
                        if(!job.Cancelled && !p.HasExited) {timeout=true;p.Kill();}
                    }
                }
                exited=p.WaitForExit(500);
                if(exited) code=p.ExitCode;
                complete=Task.WaitAll(new[]{output,errors},1000);
            } catch(Exception) {
                // Producer, pipe or OS failure leaves effects unverified.
            } finally {
                if(!exited) {
                    try {
                        if(!p.HasExited) p.Kill();
                        exited=p.WaitForExit(250);
                        if(exited) code=p.ExitCode;
                    } catch(Exception) {}
                }
                lock(jobs) {
                    job.Completed=Wire.Now;
                    job.Incomplete=!complete;
                    job.Exit=code;
                    job.TimedOut=timeout;
                    job.Exited=exited;
                    job.State=!exited?"unknown":job.Cancelled?"cancelled":timeout?"timed_out":
                        !complete?"unknown":code==0?"succeeded":"failed";
                    jobs.Remove(token);
                }
                p.Dispose();
            }
        }
    }
}
