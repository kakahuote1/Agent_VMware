#if TESTING
using System;
using System.Runtime.InteropServices;
using System.Text;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    internal sealed partial class WindowDesktop {
        [DllImport("user32.dll",CharSet=CharSet.Unicode)]
        static extern IntPtr CreateWindowEx(uint exStyle,string name,string title,uint style,int x,int y,
            int width,int height,IntPtr parent,IntPtr menu,IntPtr module,IntPtr param);
        [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr window);

        // HWND_MESSAGE never participates in Z order, rendering, or input focus.
        // EM_SETSEL supplies deterministic offsets in place of real pointer events.
        internal sealed class EditFixture : Desktop, IDisposable {
            readonly IntPtr h;
            internal EditFixture() {
                h=CreateWindowEx(0,"Edit","abcdef",0x40000004,0,0,160,60,
                    new IntPtr(-3),IntPtr.Zero,IntPtr.Zero,IntPtr.Zero);
                Wire.Require(h!=IntPtr.Zero && !IsWindowVisible(h),"TEST_CONTROL");
            }
            public void Dispose() { Wire.Require(DestroyWindow(h),"TEST_DESTROY"); }
            internal string Selection {get{return SelectionState(h,Wire.Now+1000);}}
            internal string Value {
                get {
                    var text=new StringBuilder(4097);
                    IntPtr result;
                    Wire.Require(EditText(h,0x0d,new IntPtr(4097),text,0x22,500,out result)!=IntPtr.Zero);
                    return text.ToString();
                }
            }
            protected override Snapshot Read() {
                var snapshot=new Snapshot{Width=160,Height=60};
                snapshot.Nodes.Add(new Node{nodeId="edit",role="Edit",enabled=true,focused=true,
                    bounds=new Box{width=160,height=60},Signature=Wire.Key(Value)+Selection});
                return snapshot;
            }
            protected override string Capture(Snapshot before) {throw new NotSupportedException();}
            protected override bool Dispatch(Desktop.Action plan,Node target,Snapshot before) {
                IntPtr result;
                if(plan.Kind=="text") {
                    var text=new StringBuilder(4097);
                    text.Append(plan.Text);
                    Wire.Require(EditText(h,0x0c,IntPtr.Zero,text,0x22,500,out result)!=IntPtr.Zero && result!=IntPtr.Zero);
                    return Value==plan.Text;
                }
                int start=plan.Kind=="key"?0:plan.X;
                int end=plan.Kind=="drag"?plan.ToX:start;
                Wire.Require(SendMessageTimeout(h,0xb1,new IntPtr(start),new IntPtr(end),0x22,500,out result)!=IntPtr.Zero);
                return false;
            }
        }
    }
    internal static partial class Offline {
        static void ClassicEditPolicy() {
            using(var edit=new WindowDesktop.EditFixture()) {
                var initial=Data(edit.Execute("desktop.observe",Data(new {launchId="classic"})));
                string first=Wire.HashField(initial,"revision"),revision=first;
                var cases=new[]{
                    new {args=Data(new {actionType="click",x=2,y=4}),selection="[2,2]"},
                    new {args=Data(new {actionType="drag",x=2,y=4,toX=5,toY=4}),selection="[2,5]"},
                    new {args=Data(new {actionType="key",key="Home"}),selection="[0,0]"}
                };
                foreach(var test in cases) {
                    test.args["launchId"]="classic";
                    test.args["revision"]=revision;
                    var result=Data(edit.Execute("desktop.act",test.args));
                    Assert(Wire.Flag(result,"changed") && Wire.Flag(result,"verified") &&
                        edit.Value=="abcdef" && edit.Selection==test.selection,"selection-only revision");
                    revision=Wire.HashField(result,"revision");
                    if(test==cases[0])
                        Denied(()=>edit.Execute("desktop.act",test.args),"STALE_REVISION");
                }
                var home=cases[2].args;
                home["revision"]=revision;
                Assert(!Wire.Flag(Data(edit.Execute("desktop.act",home)),"verified"),"stationary caret verified");
                var clear=Data(edit.Execute("desktop.act",Data(new {
                    launchId="classic",revision,actionType="text",nodeId="edit",text=""
                })));
                Assert(edit.Value=="" && Wire.Flag(clear,"changed") && Wire.Flag(clear,"verified"),"empty text did not clear");
                Assert(!Wire.Json(initial).Contains("abcdef") && !Wire.Json(initial).Contains("[0,0]"),"private edit state leaked");
            }
            Console.WriteLine("W20 message-only Edit caret, selection and clearing PASS");
        }
    }
}
#endif
