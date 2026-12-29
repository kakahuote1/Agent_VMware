using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace AgentVMware {
    // Only HWND-directed messages and UI Automation patterns. No system input queue,
    // screen DC, focus change, clipboard, process attach, or other top-level window.
    internal sealed partial class WindowDesktop : Desktop {
        [StructLayout(LayoutKind.Sequential)]
        struct Client { internal int Left,Top,Right,Bottom; }
        [StructLayout(LayoutKind.Sequential)]
        struct ThreadInfo {
            internal int Size,Flags;
            internal IntPtr Active,Focus,Capture,Menu,Move,Caret;
            internal Client CaretRect;
        }
        delegate bool Visit(IntPtr handle,IntPtr data);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h,Visit visit,IntPtr data);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
        [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid,ref ThreadInfo info);
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint kind);
        [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out Client rc);
        [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h,ref Point point);
        [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h,ref Point point);
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
        [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
        [DllImport("user32.dll")] static extern uint MapVirtualKey(uint key,uint kind);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)]
        static extern IntPtr SendMessageTimeout(IntPtr h,uint message,IntPtr w,IntPtr l,uint flags,uint timeout,out IntPtr result);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)]
        static extern int GetClassName(IntPtr h,StringBuilder buffer,int length);
        [DllImport("user32.dll",EntryPoint="GetWindowLongW")]
        static extern int GetWindowLong(IntPtr h,int index);
        [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW",CharSet=CharSet.Unicode)]
        static extern IntPtr EditText(IntPtr h,uint message,IntPtr w,StringBuilder buffer,uint flags,uint timeout,out IntPtr result);
        [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW",ExactSpelling=true)]
        static extern IntPtr GetEditSelection(IntPtr h,uint message,ref int start,ref int end,uint flags,uint timeout,out IntPtr result);

        readonly IntPtr window;
        readonly int pid;
        readonly Func<bool> valid;
        readonly long until;
        Point origin;
        int width,height;
        internal WindowDesktop(IntPtr window,int pid,Func<bool> valid,long until) {
            this.window=window; this.pid=pid; this.valid=valid; this.until=until;
        }
        uint Owned(IntPtr handle) {
            uint owner;
            uint tid=GetWindowThreadProcessId(handle,out owner);
            Wire.Require(tid!=0 && owner==pid && GetAncestor(handle,2)==window,"NOT_OWNED");
            return tid;
        }
        internal static void RequireContext(bool unlocked,bool owned,bool active) {
            Wire.Require(unlocked,"INTERACTIVE_SESSION_REQUIRED");
            Wire.Require(owned,"NOT_OWNED");
            Wire.Require(active,"WINDOW_NOT_ACTIVE");
        }
        void Guard() {
            Wire.Budget(until);
            RequireContext(Interactive.Unlocked(),window!=IntPtr.Zero && valid(),
                GetForegroundWindow()==window && IsWindowVisible(window) && IsWindowEnabled(window) && !IsIconic(window));
            Owned(window);
            Client rc;
            Point location=new Point();
            Wire.Require(GetClientRect(window,out rc) && ClientToScreen(window,ref location),"WINDOW_UNAVAILABLE");
            Wire.Require(rc.Right>0 && rc.Bottom>0 && rc.Right<=32768 && rc.Bottom<=32768,"WINDOW_UNAVAILABLE");
            if(width==0) { width=rc.Right; height=rc.Bottom; origin=location; }
            Wire.Require(origin==location && width==rc.Right && height==rc.Bottom,"STALE_REVISION");
        }
        void CheckDescendants() {
            bool foreign=false;
            EnumChildWindows(window,(h,unused)=>{
                uint owner;
                if(GetWindowThreadProcessId(h,out owner)==0 || owner!=pid) foreign=true;
                return !foreign;
            },IntPtr.Zero);
            Wire.Require(!foreign,"NOT_OWNED");
        }
        static string Label(string s,int count) {
            if(String.IsNullOrEmpty(s)) return "";
            if(s.Length<=count) return s;
            return s.Substring(0,Char.IsHighSurrogate(s[count-1])?count-1:count);
        }
        Box Bounds(System.Windows.Rect rect) {
            if(rect.IsEmpty || Double.IsInfinity(rect.Width) || Double.IsInfinity(rect.Height)) return new Box();
            int left=(int)Math.Max(0,Math.Min(width,Math.Floor(rect.Left-origin.X)));
            int top=(int)Math.Max(0,Math.Min(height,Math.Floor(rect.Top-origin.Y)));
            int right=(int)Math.Max(0,Math.Min(width,Math.Ceiling(rect.Right-origin.X)));
            int bottom=(int)Math.Max(0,Math.Min(height,Math.Ceiling(rect.Bottom-origin.Y)));
            return new Box{x=left,y=top,width=Math.Max(0,right-left),height=Math.Max(0,bottom-top)};
        }
        void CheckElement(AutomationElement element) {
            Wire.Require(element.Current.ProcessId==pid,"NOT_OWNED");
            int native=element.Current.NativeWindowHandle;
            if(native!=0) Owned(new IntPtr(native));
        }
        // Classic multi-line Edit controls (including older Notepad versions)
        // can expose TextPattern without a writable UIA ValuePattern.
        bool ClassicEdit(IntPtr h) {
            if(h==IntPtr.Zero || h==window) return false;
            Owned(h);
            var name=new StringBuilder(64);
            return GetClassName(h,name,name.Capacity)>0 && name.ToString()=="Edit";
        }
        // EM_GETSEL marshals DWORD endpoints, even if the packed 16-bit return
        // value overflows. A zero-length selection identifies the caret.
        static string SelectionState(IntPtr h,long until) {
            int start=-1,end=-1;
            IntPtr result;
            Wire.Require(GetEditSelection(h,0xb0,ref start,ref end,0x22,
                (uint)Math.Min(1000,Wire.Budget(until)),out result)!=IntPtr.Zero &&
                start>=0 && end>=start,"SELECTION_UNAVAILABLE");
            return Wire.Json(new[]{start,end});
        }
        string Edit(IntPtr h,string replacement) {
            Guard();
            Wire.Require(ClassicEdit(h),"TEXT_UNSUPPORTED");
            int style=GetWindowLong(h,-16);
            Wire.Require(style!=0 && (style&0x20)==0,"PASSWORD_CONTROL");
            bool write=replacement!=null;
            Wire.Require(!write||(style&0x800)==0,"TEXT_UNSUPPORTED");
            var buffer=new StringBuilder(4097);
            if(write) buffer.Append(replacement);
            IntPtr result;
            Wire.Require(EditText(h,write?0x0cu:0x0du,write?IntPtr.Zero:new IntPtr(4097),buffer,0x22,
                (uint)Math.Min(1000,Wire.Budget(until)),out result)!=IntPtr.Zero &&
                (!write||result!=IntPtr.Zero),write?"EFFECT_UNVERIFIED":"TEXT_UNSUPPORTED");
            return buffer.ToString();
        }
        void Walk(Snapshot snapshot,AutomationElement element,string parent,int depth) {
            Wire.Budget(until);
            if(snapshot.Nodes.Count>=192 || depth>=24) { snapshot.Truncated=true; return; }
            CheckElement(element);
            var current=element.Current;
            IntPtr native=new IntPtr(current.NativeWindowHandle);
            bool classic=ClassicEdit(native);
            bool password=current.IsPassword;
            if(classic) {
                int style=GetWindowLong(native,-16);
                Wire.Require(style!=0,"NODE_UNAVAILABLE");
                password=password || (style&0x20)!=0;
            }
            string role=current.ControlType.ProgrammaticName;
            var node=new Node{
                nodeId="n"+snapshot.Nodes.Count,parentId=parent,Element=element,
                role=role.StartsWith("ControlType.",StringComparison.Ordinal)?role.Substring(12):role,
                name=password?"":Label(current.Name,160),automationId=password?"":Label(current.AutomationId,96),
                password=password,focused=current.HasKeyboardFocus,enabled=current.IsEnabled,
                bounds=current.IsOffscreen?new Box():Bounds(current.BoundingRectangle)
            };
            // Values affect stale-action detection but never appear in the control tree.
            string state="";
            object pattern;
            if(!password) {
                if(element.TryGetCurrentPattern(ValuePattern.Pattern,out pattern))
                    state+=Wire.Key(((ValuePattern)pattern).Current.Value??"");
                else if(classic) state+=Wire.Key(Edit(native,null));
                if(classic) {
                    Guard();
                    Wire.Require(ClassicEdit(native),"NODE_UNAVAILABLE");
                    int style=GetWindowLong(native,-16);
                    Wire.Require(style!=0 && (style&0x20)==0,"PASSWORD_CONTROL");
                    state+=SelectionState(native,until);
                }
                if(element.TryGetCurrentPattern(TogglePattern.Pattern,out pattern))
                    state+="t"+((TogglePattern)pattern).Current.ToggleState;
                if(element.TryGetCurrentPattern(SelectionItemPattern.Pattern,out pattern))
                    state+="s"+((SelectionItemPattern)pattern).Current.IsSelected;
            }
            node.Signature=Wire.Key(Wire.Json(element.GetRuntimeId())+state);
            snapshot.Nodes.Add(node);
            if(password) return;
            TreeWalker walker=TreeWalker.ControlViewWalker;
            for(var child=walker.GetFirstChild(element);child!=null;child=walker.GetNextSibling(child)) {
                Walk(snapshot,child,node.nodeId,depth+1);
                if(snapshot.Truncated) return;
            }
        }
        protected override Snapshot Read() {
            Guard();
            CheckDescendants();
            var snapshot=new Snapshot{Width=width,Height=height};
            Walk(snapshot,AutomationElement.FromHandle(window),null,0);
            Guard();
            return snapshot;
        }
        protected override string Capture(Snapshot snapshot) {
            using(var bitmap=new Bitmap(width,height,PixelFormat.Format24bppRgb)) {
                Guard();
                CheckDescendants();
                using(var graphics=Graphics.FromImage(bitmap)) {
                    IntPtr dc=graphics.GetHdc();
                    try { Wire.Require(PrintWindow(window,dc,1),"CAPTURE_UNAVAILABLE"); }
                    finally { graphics.ReleaseHdc(dc); }
                }
                Guard();
                CheckDescendants();
                return Encode(bitmap);
            }
        }
        IntPtr Hit(Snapshot snapshot,int x,int y,out Point screen) {
            snapshot.CheckPoint(x,y);
            screen=new Point(origin.X+x,origin.Y+y);
            IntPtr target=WindowFromPoint(screen);
            Owned(target);
            Wire.Require(IsWindowVisible(target)&&IsWindowEnabled(target),"NODE_UNAVAILABLE");
            return target;
        }
        static int Packed(Point p) {
            Wire.Require(p.X>=short.MinValue && p.Y>=short.MinValue && p.X<=short.MaxValue && p.Y<=short.MaxValue,"OUTSIDE_WINDOW");
            return (p.X & 65535) | (p.Y<<16);
        }
        static int Local(IntPtr h,Point screen) {
            Wire.Require(ScreenToClient(h,ref screen),"WINDOW_UNAVAILABLE");
            return Packed(screen);
        }
        void Send(IntPtr h,uint message,int w,int l) {
            Guard();
            Owned(h);
            IntPtr result;
            Wire.Require(SendMessageTimeout(h,message,new IntPtr(w),new IntPtr(l),0x22,
                (uint)Math.Min(1000,Wire.Budget(until)),out result)!=IntPtr.Zero,"EFFECT_UNVERIFIED");
        }
        IntPtr Focus() {
            var info=new ThreadInfo {Size=Marshal.SizeOf(typeof(ThreadInfo))};
            Wire.Require(GetGUIThreadInfo(Owned(window),ref info) && info.Active==window &&
                info.Focus!=IntPtr.Zero && info.Menu==IntPtr.Zero,"NO_FOCUS");
            Owned(info.Focus);
            return info.Focus;
        }
        protected override bool Dispatch(Action plan,Node target,Snapshot snapshot) {
            Guard();
            int x=plan.X,y=plan.Y;
            if(target!=null) {
                var element=target.Element;
                CheckElement(element);
                Wire.Require(!element.Current.IsPassword && element.Current.IsEnabled &&
                    !element.Current.IsOffscreen,"NODE_UNAVAILABLE");
                object pattern;
                if(plan.Kind=="text") {
                    Wire.Require(plan.Node!=null || element.Current.HasKeyboardFocus,"NO_FOCUS");
                    if(!element.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)) {
                        IntPtr edit=new IntPtr(element.Current.NativeWindowHandle);
                        Edit(edit,plan.Text);
                        try { return Edit(edit,null)==plan.Text; }
                        catch(Exception) { throw new Rejected("EFFECT_UNVERIFIED"); }
                    }
                    var value=(ValuePattern)pattern;
                    Wire.Require(!value.Current.IsReadOnly,"TEXT_UNSUPPORTED");
                    Guard();
                    try {
                        value.SetValue(plan.Text);
                        Guard();
                        CheckElement(element);
                        return value.Current.Value==plan.Text;
                    } catch(Exception) { throw new Rejected("EFFECT_UNVERIFIED"); }
                }
                if(element.TryGetCurrentPattern(InvokePattern.Pattern,out pattern)) {
                    Guard();
                    ((InvokePattern)pattern).Invoke();
                    return false;
                }
                x=target.bounds.x+target.bounds.width/2;
                y=target.bounds.y+target.bounds.height/2;
            }
            if(plan.Kind=="key") {
                IntPtr focused=Focus();
                int bits=1|((int)MapVirtualKey((uint)plan.Key,0)<<16);
                if(plan.Key>=33 && plan.Key<=46) bits|=1<<24;
                Send(focused,0x100,plan.Key,bits);
                try {
                    if((plan.Key==8||plan.Key==9||plan.Key==13||plan.Key==32) && ClassicEdit(focused))
                        Send(focused,0x102,plan.Key,bits);
                    Send(focused,0x101,plan.Key,bits|unchecked((int)0xc0000000));
                }
                catch(Exception) { throw new Rejected("EFFECT_UNVERIFIED"); }
                return false;
            }
            Point start;
            IntPtr handle=Hit(snapshot,x,y,out start);
            if(plan.Kind=="scroll") {
                Send(handle,0x20a,plan.Delta<<16,Packed(start));
                return false;
            }
            int previous=Local(handle,start);
            Send(handle,0x201,1,previous);
            try {
                if(plan.Kind=="drag") {
                    for(int i=1;i<=12;i++) {
                        Point screen;
                        Hit(snapshot,x+(plan.ToX-x)*i/12,y+(plan.ToY-y)*i/12,out screen);
                        previous=Local(handle,screen);
                        Send(handle,0x200,1,previous);
                        Thread.Sleep(8);
                    }
                }
            } catch(Exception) { throw new Rejected("EFFECT_UNVERIFIED"); }
            finally {
                try { Send(handle,0x202,0,previous); }
                catch(Exception) { throw new Rejected("EFFECT_UNVERIFIED"); }
            }
            return false;
        }
    }
}
