using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Windows.Automation;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    // Pure parsing and revision checks are shared by the listener, companion and offline tests.
    internal abstract class Desktop {
        internal static bool Supports(string op) {
            return op=="desktop.observe"||op=="desktop.capture"||op=="desktop.act";
        }
        static readonly Dictionary<string,int> Keys=new Dictionary<string,int>(StringComparer.OrdinalIgnoreCase) {
            {"Enter",13},{"Tab",9},{"Escape",27},{"Backspace",8},{"Delete",46},{"Space",32},
            {"Left",37},{"Up",38},{"Right",39},{"Down",40},{"PageUp",33},{"PageDown",34},{"End",35},{"Home",36}
        };
        internal sealed class Action {
            internal string Kind,Revision,Node,Text;
            internal int X,Y,ToX,ToY,Key,Delta;
        }
        internal static Action Validate(string op,Map a) {
            Wire.Require(Supports(op),"UNSUPPORTED");
            Wire.Id(a,"launchId");
            if(op!="desktop.act") { Wire.Require(a.Count==1); return null; }
            var plan=new Action{Kind=Wire.Text(a,"actionType"),Revision=Wire.HashField(a,"revision")};
            if(plan.Kind=="text" || (plan.Kind=="click"&&a.ContainsKey("nodeId"))) {
                if(a.ContainsKey("nodeId")) plan.Node=Wire.Id(a,"nodeId");
                if(plan.Kind=="text") {
                    plan.Text=Wire.Text(a,"text",null,true);
                    Wire.Require(plan.Text.Length<=4096 && a.Count==(plan.Node==null?4:5));
                    Wire.Utf8.GetByteCount(plan.Text);
                } else Wire.Require(a.Count==4);
            } else if(plan.Kind=="key") {
                Wire.Require(a.Count==4 && Keys.TryGetValue(Wire.Text(a,"key"),out plan.Key));
            } else {
                plan.X=(int)Wire.Num(a,"x",32767);
                plan.Y=(int)Wire.Num(a,"y",32767);
                if(plan.Kind=="drag") {
                    plan.ToX=(int)Wire.Num(a,"toX",32767);
                    plan.ToY=(int)Wire.Num(a,"toY",32767);
                    Wire.Require(a.Count==7 && (plan.ToX!=plan.X||plan.ToY!=plan.Y));
                } else if(plan.Kind=="scroll") {
                    object delta;
                    Wire.Require(a.Count==6 && a.TryGetValue("delta",out delta) && delta is int);
                    plan.Delta=(int)a["delta"];
                    Wire.Require(plan.Delta!=0 && plan.Delta>=-1200 && plan.Delta<=1200);
                } else Wire.Require(plan.Kind=="click" && a.Count==5);
            }
            return plan;
        }
        internal sealed class Node {
            public string nodeId,parentId,role,name,automationId;
            public bool enabled,focused,password;
            public Box bounds;
            internal AutomationElement Element;
            internal string Signature;
        }
        internal sealed class Box {
            public int x,y,width,height;
            internal bool Contains(int px,int py) {
                return px>=x && py>=y && px<x+width && py<y+height;
            }
        }
        internal sealed class Snapshot {
            internal int Width,Height;
            internal bool Truncated;
            internal readonly List<Node> Nodes=new List<Node>();
            internal string Revision(string launchId) {
                return Wire.Key(Wire.Json(new {launchId,Width,Height,Truncated,Nodes,
                    identity=Nodes.Select(n=>n.Signature).ToArray()}));
            }
            internal void CheckPoint(int x,int y) {
                Wire.Require(x>=0 && x<Width && y>=0 && y<Height,"OUTSIDE_WINDOW");
                Wire.Require(!Nodes.Any(n=>n.password && n.bounds.Contains(x,y)),"PASSWORD_CONTROL");
            }
            internal Node Target(Action action) {
                if(action.Node!=null || action.Kind=="text") {
                    Node node;
                    if(action.Node==null) {
                        var focused=Nodes.Where(n=>n.focused).ToArray();
                        Wire.Require(focused.Length==1,"NO_FOCUS");
                        node=focused[0];
                    } else {
                        node=Nodes.FirstOrDefault(n=>n.nodeId==action.Node);
                        Wire.Require(node!=null,"NODE_NOT_FOUND");
                    }
                    Wire.Require(!node.password,"PASSWORD_CONTROL");
                    Wire.Require(node.enabled && node.bounds.width>0 && node.bounds.height>0,"NODE_UNAVAILABLE");
                    return node;
                }
                if(action.Kind=="key") {
                    Wire.Require(!Nodes.Any(n=>n.password && n.focused),"PASSWORD_CONTROL");
                    Wire.Require(Nodes.Any(n=>n.focused && n.enabled),"NO_FOCUS");
                } else {
                    CheckPoint(action.X,action.Y);
                    if(action.Kind=="drag") CheckPoint(action.ToX,action.ToY);
                }
                return null;
            }
        }
        // The encrypted private queue and the TLS frame must both fit in 1 MiB.
        internal static void CheckSize(int width,int height) {
            Wire.Require(width>0 && height>0 && width<=4096 && height<=4096 &&
                (long)width*height<=4096*2160,"CAPTURE_LIMIT");
        }
        internal static string Encode(Bitmap image) {
            CheckSize(image.Width,image.Height);
            using(var png=new MemoryStream()) {
                image.Save(png,ImageFormat.Png);
                Wire.Require(png.Length<=512*1024,"CAPTURE_LIMIT");
                return Convert.ToBase64String(png.ToArray());
            }
        }
        protected abstract Snapshot Read();
        protected abstract string Capture(Snapshot snapshot);
        protected abstract bool Dispatch(Action action,Node target,Snapshot snapshot);
        internal object Execute(string op,Map args) {
            Action plan=Validate(op,args);
            string launchId=Wire.Id(args,"launchId");
            Snapshot before=Read();
            string previousRevision=before.Revision(launchId);
            if(op=="desktop.observe") return new {launchId,revision=previousRevision,nodes=before.Nodes,
                width=before.Width,height=before.Height,truncated=before.Truncated};
            // Hidden/truncated descendants could include a password field or an unverified target.
            Wire.Require(!before.Truncated,"TREE_INCOMPLETE");
            if(op=="desktop.capture") {
                Wire.Require(!before.Nodes.Any(n=>n.password),"PASSWORD_CONTROL");
                CheckSize(before.Width,before.Height);
                string base64=Capture(before);
                Wire.Require(Read().Revision(launchId)==previousRevision,"STALE_REVISION");
                return new {launchId,revision=previousRevision,base64,mimeType="image/png",width=before.Width,height=before.Height};
            }
            Wire.Require(previousRevision==plan.Revision,"STALE_REVISION");
            Node node=before.Target(plan);
            bool confirmed=Dispatch(plan,node,before);
            try {
                string revision=Read().Revision(launchId);
                bool changed=revision!=previousRevision;
                return new {launchId,revision,previousRevision,actionType=plan.Kind,changed,
                    verified=plan.Kind=="text"?confirmed:changed};
            } catch(Exception) { throw new Rejected("EFFECT_UNVERIFIED"); }
        }
    }
}
