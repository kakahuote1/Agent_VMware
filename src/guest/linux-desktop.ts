import {randomBytes} from "node:crypto";
import {deflateSync} from "node:zlib";
import {Fault, type Context} from "../common.js";
import {bytes,check,digest,effect,id,integer,sha,type Args} from "./shared.js";

type Run=(program:string,argv:string[],ctx:Context)=>Promise<Args>;
const operations=["gui","gui.launch","gui.close","desktop.observe","desktop.capture","desktop.act"];
const changes=new Set(["gui.launch","gui.close","desktop.act"]);
const keys=["Enter","Tab","Escape","Backspace","Delete","Left","Right","Up","Down","Home","End","PageUp","PageDown","Space"];
const actions=["click","text","key","drag","scroll"];
const ids=["editor","clear"];
const hex32=/^[a-f0-9]{32}$/;
const hex64=/^[a-f0-9]{64}$/;
const randomId=()=>randomBytes(16).toString("hex");
// Only the enrolled SSH profile supplies this option. Never accept it from tool arguments.
function profileDisplay(path?:string){
  if(path===undefined)return {};
  if(typeof path!=="string"||path.length>1024||!/^\/(?:[A-Za-z0-9_.-]+\/){2,}Xvfb$/.test(path)||
     path.slice(1).split("/").some(p=>!p||p==="."||p===".."||Buffer.byteLength(p)>255)||
     path==="/var/tmp/Xvfb")
    throw new Fault("XVFB_PATH_DENIED","A dedicated absolute Linux Xvfb path is required");
  return {xvfbPath:path};
}
function argument(ok:unknown):asserts ok {
  if(!ok)throw new Fault("INVALID_ARGUMENT","Invalid Linux desktop action or target");
}
function action(a:Args){
  const {actionType,nodeId,text,key,x,y,toX,toY,delta}=a;
  const revision=digest(a.revision);
  argument(revision===a.revision && actions.includes(actionType));
  const fields:Record<string,string[]>={click:["nodeId","x","y"],text:["nodeId","text"],key:["key"],drag:["x","y","toX","toY"],scroll:["x","y","delta"]};
  const result:Args={revision,actionType};
  for(const [name,value] of Object.entries({nodeId,text,key,x,y,toX,toY,delta})){
    if(value===undefined)continue;
    argument(fields[actionType].includes(name));
    result[name]=value;
  }
  if(actionType==="click" && nodeId!==undefined)argument(ids.includes(nodeId)&&x===undefined&&y===undefined);
  else if(actionType==="text")argument((nodeId===undefined||nodeId==="editor") && typeof text==="string" &&
    text.length>0 && text.length<=4096 && !/[\0\ud800-\udfff]/u.test(text));
  else if(actionType==="key")argument(keys.includes(key));
  else {
    integer(x,0,32767);integer(y,0,32767);
    if(actionType==="drag"){integer(toX,0,32767);integer(toY,0,32767);argument(x!==toX||y!==toY);}
    if(actionType==="scroll")argument(integer(delta,-1200,1200)!==0);
  }
  return result;
}

// Fail closed on incomplete receipts. A lost write response cannot establish that no input was sent.
function resultFor(q:Args,value:Args):Args {
  function valid(ok:unknown):asserts ok {
    if(!ok)throw new Fault("PROTOCOL_ERROR","Invalid Linux desktop result");
  }
  const op=q.op;
  valid(value&&typeof value==="object"&&!Array.isArray(value));
  if(op==="probe"){
    const {python3,gtk3,xvfb,x11}=value;
    valid([python3,gtk3,xvfb,x11].every(x=>typeof x==="boolean"));
    valid(!q.xvfbPath||!x11);
    const available=python3&&gtk3&&(xvfb||x11);
    return {available,backend:available?(xvfb?"xvfb":"x11"):"none",dependencies:{python3,gtk3,xvfb,x11},
      ...(q.xvfbPath&&!xvfb?{reason:"XVFB_PATH_DENIED"}:{}),
      apps:available?["editor"]:[],capabilities:available?[...operations]:[]};
  }
  const owned=(r:Args)=>{
    valid(r&&r.app==="editor"&&r.owned===true&&r.hasWindow===true&&["xvfb","x11"].includes(r.backend)&&
      typeof r.launchId==="string"&&hex32.test(r.launchId)&&Number.isSafeInteger(r.pid)&&r.pid>1);
    return {launchId:r.launchId,pid:r.pid,app:r.app,owned:true,hasWindow:true,backend:r.backend};
  };
  if(op==="gui"){
    valid(Array.isArray(value.launches)&&value.launches.length<=32);
    const launches=value.launches.map(owned);
    valid(!q.launchId||launches.length===1&&launches[0].launchId===q.launchId);
    return {interactive:launches.length>0,launches};
  }
  valid(value.launchId===q.launchId);
  if(op==="gui.launch"){
    valid(!q.xvfbPath||value.backend==="xvfb");
    return owned(value);
  }
  if(op==="gui.close"){
    valid(value.closed===true&&value.exited===true);
    return {launchId:q.launchId,closed:true,exited:true};
  }
  const {launchId,revision,width,height,nodes,clientWidth,clientHeight}=value;
  valid(typeof revision==="string"&&hex64.test(revision));
  const dim=(n:number)=>Number.isInteger(n)&&n>0&&n<=32768;
  valid(dim(width)&&dim(height));
  if(op==="desktop.capture"){
    const content=bytes(value.base64,45000);
    valid(value.mimeType==="image/png"&&dim(clientWidth)&&dim(clientHeight)&&width<=clientWidth&&height<=clientHeight&&
      content.length>=45&&content.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex"))&&
      content.toString("ascii",12,16)==="IHDR"&&content.readUInt32BE(16)===width&&content.readUInt32BE(20)===height&&
      content.toString("ascii",content.length-8,content.length-4)==="IEND"&&sha(content)===value.sha256);
    return {launchId,revision,width,height,clientWidth,clientHeight,mimeType:"image/png",base64:value.base64,sha256:value.sha256,bytes:content.length};
  }
  valid(Array.isArray(nodes)&&nodes.length===ids.length&&nodes.every((n:Args,i:number)=>{
    const b=n?.bounds;
    return n?.nodeId===ids[i]&&n.role===(i?"button":"textbox")&&typeof n.name==="string"&&b&&
      Number.isInteger(b.x)&&b.x>=0&&Number.isInteger(b.y)&&b.y>=0&&dim(b.width)&&dim(b.height)&&
      b.x+b.width<=width&&b.y+b.height<=height;
  }));
  if(op==="desktop.observe")return {launchId,revision,width,height,nodes,truncated:false};
  valid(value.applied===true&&value.previousRevision===q.revision&&revision!==q.revision&&
    typeof value.changed==="boolean"&&value.actionType===q.actionType);
  return {launchId,revision,actionType:q.actionType,applied:true,changed:value.changed,previousRevision:q.revision,
    verified:q.actionType==="text"||value.changed};
}

const failures=new Set(["NOT_OWNED","DESKTOP_UNAVAILABLE","XVFB_PATH_DENIED","STALE_REVISION","TARGET_NOT_FOUND","INVALID_ARGUMENT",
  "CAPTURE_UNAVAILABLE","DESKTOP_BUSY","LIMIT_EXCEEDED","REQUEST_EXPIRED"]);
async function request(payload:Args,ctx:Context,run:Run):Promise<Args>{
  const write=changes.has(payload.op);
  const q={...payload,nonce:randomId(),budget:Math.min(check(ctx),15000)};
  const encoded=deflateSync(JSON.stringify(q)).toString("base64");
  // run is ssh.command and owns the final beforeDispatch check, after the SSH guards are prepared.
  const raw=await run("/usr/bin/python3",["-I","-S","-c",helper,encoded],write?ctx:{...ctx,beforeDispatch:undefined});
  let wire;
  try {
    if(raw.truncated||raw.exitCode!==0||raw.timedOut||typeof raw.stdout!=="string"||Buffer.byteLength(raw.stdout)>65536)throw Error();
    wire=JSON.parse(raw.stdout);
    if(wire?.nonce!==q.nonce||wire?.op!==payload.op||typeof wire.ok!=="boolean")throw Error();
    if(wire.ok)return resultFor(q,wire.result);
    if(!failures.has(wire.code))throw Error();
  }catch{
    if(write)throw effect();
    throw new Fault("PROTOCOL_ERROR","Incomplete Linux desktop receipt");
  }
  throw new Fault(wire.code,"Linux desktop request declined",{retryable:false});
}
export async function probeLinuxDesktop(ctx:Context,run:Run,xvfbPath?:string){
  try {return await request({op:"probe",...profileDisplay(xvfbPath)},ctx,run);}
  catch(e) {
    if(e instanceof Fault&&e.code==="GUEST_FAILED"&&[126,127].includes(e.details.exitCode))
      return resultFor({op:"probe"},{python3:false,gtk3:false,xvfb:false,x11:false});
    throw e;
  }
}
export async function linuxDesktop(op:string,a:Args,ctx:Context,run:Run,xvfbPath?:string):Promise<Args>{
  if(!operations.includes(op))throw new Fault("UNSUPPORTED","Unknown Linux desktop operation");
  const owner=sha(JSON.stringify([id(a.sessionId),digest(a.expectedIdentity)]));
  const q:Args={op,owner};
  if(op==="gui.launch"){
    if(a.app!=="editor")throw new Fault("PROGRAM_DENIED","Linux supports only the owned editor");
    Object.assign(q,profileDisplay(xvfbPath));
    q.launchId=randomId();q.app=a.app;
  }else if(op!=="gui"||a.launchId!==undefined){
    argument(typeof a.launchId==="string"&&hex32.test(a.launchId));
    q.launchId=a.launchId;
  }
  if(op==="desktop.act")Object.assign(q,action(a));
  try {return await request(q,ctx,run);}
  catch(e){
    if(e instanceof Fault&&e.code==="GUEST_FAILED"){
      if([126,127].includes(e.details.exitCode))throw new Fault("DESKTOP_UNAVAILABLE","Linux requires /usr/bin/python3");
      if(changes.has(op))throw effect();
    }
    throw e;
  }
}

// The only Python code sent over SSH is this fixed source. A separate base64 argument holds
// bounded JSON data. Compression keeps OpenSSH's Windows command line below its size limit.
const source=String.raw`
import base64, ctypes as c, hashlib, json, os, re, select, signal, socket, stat, struct, subprocess, sys, time, zlib

P, I, D = c.c_void_p, c.c_int, c.c_double
XVFB = "/usr/bin/Xvfb"
SIZE = 65536
now = time.monotonic

class Declined(Exception):
    pass

def require(ok, code="INVALID_ARGUMENT"):
    if not ok:
        raise Declined(code)

def pack(value):
    data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    require(len(data)<SIZE, "LIMIT_EXCEEDED")
    return data

def receipt(q, result=None, code=None):
    return pack(dict(nonce=q["nonce"], op=q["op"], ok=code is None, result=result, code=code))

def trusted_entry(info,uid,leaf,shared):
    if info.st_uid not in (0,uid):
        return False
    mode = info.st_mode
    if leaf:
        return stat.S_ISREG(mode) and info.st_nlink==1 and not mode & 0o6022 and bool(mode & 0o111)
    return stat.S_ISDIR(mode) and (not mode & 0o022 or (shared and info.st_uid==0 and bool(mode & stat.S_ISVTX)))

def open_xvfb(path):
    # Walk by directory descriptor. O_PATH plus O_NOFOLLOW pins even the final inode;
    # reject links before opening it as a file. Execute that descriptor, never re-resolve it.
    parts = path.split("/")
    require(len(parts)>=4 and not parts[0] and parts[-1]=="Xvfb" and path!="/var/tmp/Xvfb"
            and all(s not in ("",".","..") for s in parts[1:]),"XVFB_PATH_DENIED")
    fd = None
    try:
        flags = os.O_PATH | os.O_CLOEXEC | os.O_NOFOLLOW
        fd = os.open("/",flags | os.O_DIRECTORY)
        for i,part in enumerate(parts[1:],1):
            leaf = i==len(parts)-1
            shared = i<len(parts)-2 and "/".join(parts[:i+1]) in ("/tmp","/var/tmp")
            child = os.open(part,flags if leaf else flags | os.O_DIRECTORY,dir_fd=fd)
            os.close(fd)
            fd = child
            require(trusted_entry(os.fstat(fd),os.getuid(),leaf,shared),"XVFB_PATH_DENIED")
        pinned = "/proc/self/fd/"+str(fd)
        require(os.access(pinned,os.X_OK),"XVFB_PATH_DENIED")
        with open(pinned,"rb",buffering=0) as binary:
            require(binary.read(4)==b"\x7fELF","XVFB_PATH_DENIED")
        result,fd = fd,None
        return result
    except OSError:
        raise Declined("XVFB_PATH_DENIED")
    finally:
        if fd is not None:
            os.close(fd)

def dependencies(configured):
    if configured is None:
        xvfb = os.path.isfile(XVFB) and os.access(XVFB, os.X_OK)
    else:
        try:
            os.close(open_xvfb(configured))
            xvfb = True
        except Declined:
            xvfb = False
    gtk3 = x11 = False
    try:
        gtk = c.CDLL("libgtk-3.so.0")
        for name in ("gtk_init_check","gtk_widget_draw","gtk_text_view_get_iter_at_location",
                     "gdk_pixbuf_get_from_surface","gdk_pixbuf_save_to_buffer","cairo_image_surface_create"):
            getattr(gtk, name)
        gtk3 = True
    except (AttributeError,OSError):
        pass
    # Never guess a display number, search user sessions or connect to a forwarded/remote display.
    if configured is None and not xvfb and re.fullmatch(r":[0-9]{1,5}(\.[0-9]+)?", os.getenv("DISPLAY","")):
        try:
            lib = c.CDLL("libX11.so.6")
            lib.XOpenDisplay.restype = P
            d = lib.XOpenDisplay(None)
            if d:
                lib.XCloseDisplay(P(d))
                x11 = True
        except OSError:
            pass
    return dict(python3=True,gtk3=gtk3,xvfb=xvfb,x11=x11)

def start_display(folder,configured):
    # FamilyWild, empty display number. Xvfb chooses a free display with -displayfd.
    cookie = os.urandom(16)
    def field(data):
        return struct.pack("!H",len(data)) + data
    auth = folder+"/auth"
    with open(auth,"xb") as f:
        f.write(b"\xff\xff" + field(b"") + field(b"") + field(b"MIT-MAGIC-COOKIE-1") + field(cookie))
    os.environ["XAUTHORITY"] = auth
    parent = os.getpid()
    def guard():
        if c.CDLL(None).prctl(1,signal.SIGTERM,0,0,0)!=0 or os.getppid()!=parent:
            os._exit(1)
    rd,wr = os.pipe()
    fd = None
    try:
        if configured is not None:
            fd = open_xvfb(configured)
        executable = "/proc/self/fd/"+str(fd) if fd is not None else XVFB
        server = subprocess.Popen([configured or XVFB,"-displayfd",str(wr),"-screen","0","1024x768x24",
            "-nolisten","tcp","-auth",auth,"-noreset"],executable=executable,preexec_fn=guard,
            pass_fds=(wr,fd) if fd is not None else (wr,),env={"XAUTHORITY":auth,"LANG":"C.UTF-8"})
    except BaseException:
        os.close(rd)
        raise
    finally:
        os.close(wr)
        if fd is not None:
            os.close(fd)
    try:
        data = os.read(rd,16).strip() if select.select([rd],[],[],3)[0] else b""
        require(re.fullmatch(rb"\d{1,5}",data) and server.poll() is None,"DESKTOP_UNAVAILABLE")
        os.environ["DISPLAY"] = ":"+data.decode()
        return server
    except BaseException:
        stop_display(server)
        raise
    finally:
        os.close(rd)

def stop_display(server):
    if server and server.poll() is None:
        server.terminate()
        try:
            server.wait(1)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(1)

# A native GTK text editor. Only its own in-process widgets are accessible. No global input,
# XTest, clipboard paste or root-window capture. All requests execute on the GTK thread.
def call(name,*args,restype=None):
    fn = getattr(gtk,name)
    fn.restype = restype
    result = fn(*args)
    if restype is P:
        require(result,"DESKTOP_UNAVAILABLE")
        return P(result)
    return result

def ptr(name,*args):
    return call(name,*args,restype=P)

def num(name,*args):
    return call(name,*args,restype=I)

def drain():
    for _ in range(64):
        if not num("gtk_events_pending"):
            break
        call("gtk_main_iteration_do",0)

def start_editor():
    global gtk, win, view, clear, buf, scroll, callbacks, destroyed
    gtk = c.CDLL("libgtk-3.so.0")
    require(num("gtk_init_check",None,None),"DESKTOP_UNAVAILABLE")
    # This helper has its own GtkSettings instance. Keep cursor scrolling synchronous
    # without modifying XSettings, the desktop's configuration, or any other process.
    call("g_object_set",ptr("gtk_settings_get_default"),b"gtk-enable-animations",0,b"gtk-cursor-blink",0,None)
    win = ptr("gtk_window_new",0)
    call("gtk_window_set_title",win,b"Agent VMware - Editor")
    call("gtk_window_set_default_size",win,640,400)
    call("gtk_window_set_resizable",win,0)
    call("gtk_window_set_focus_on_map",win,0)
    box = ptr("gtk_box_new",1,6)
    call("gtk_container_add",win,box)
    scroll = ptr("gtk_scrolled_window_new",None,None)
    call("gtk_scrolled_window_set_policy",scroll,2,1)
    call("gtk_box_pack_start",box,scroll,1,1,0)
    view = ptr("gtk_text_view_new")
    buf = ptr("gtk_text_view_get_buffer",view)
    call("gtk_text_view_set_wrap_mode",view,3)
    call("gtk_container_add",scroll,view)
    clear = ptr("gtk_button_new_with_label",b"Clear")
    call("gtk_box_pack_start",box,clear,0,0,0)
    destroyed = False
    def on_destroy(*args):
        global destroyed
        destroyed = True
    def on_clear(*args):
        call("gtk_text_buffer_set_text",buf,b"",0)
    callbacks = []
    for widget,name,handler in [(win,b"destroy",on_destroy),(clear,b"clicked",on_clear)]:
        cb = c.CFUNCTYPE(None,P,P)(handler)
        callbacks.append(cb)
        call("g_signal_connect_data",widget,name,cb,None,None,0)
    call("gtk_widget_show_all",win)
    call("gtk_widget_grab_focus",view)
    drain()
    require(not destroyed and num("gtk_widget_get_mapped",win),"DESKTOP_UNAVAILABLE")
    # Keep selections local even when an existing X11 display was explicitly supplied.
    primary = ptr("gtk_clipboard_get",P(1))
    call("gtk_text_buffer_remove_selection_clipboard",buf,primary)

def bounds(widget):
    x,y = I(),I()
    require(num("gtk_widget_translate_coordinates",widget,win,0,0,c.byref(x),c.byref(y)),"TARGET_NOT_FOUND")
    return dict(x=x.value,y=y.value,width=num("gtk_widget_get_allocated_width",widget),
                height=num("gtk_widget_get_allocated_height",widget))

def text_iter():
    # GtkTextIter is an opaque stack value, generously sized and pointer-aligned.
    return (P*32)()

def offset(mark):
    it = text_iter()
    call("gtk_text_buffer_get_iter_at_mark",buf,it,ptr("gtk_text_buffer_get_"+mark,buf))
    return num("gtk_text_iter_get_offset",it)

def contents():
    require(num("gtk_text_buffer_get_char_count",buf)<=65536,"LIMIT_EXCEEDED")
    first,last = text_iter(),text_iter()
    call("gtk_text_buffer_get_bounds",buf,first,last)
    s = ptr("gtk_text_buffer_get_text",buf,first,last,1)
    try:
        return c.string_at(s).decode()
    finally:
        call("g_free",s)

def adjustment():
    return ptr("gtk_scrolled_window_get_vadjustment",scroll)

def amount(field):
    return call("gtk_adjustment_get_"+field,adjustment(),restype=D)

def observe():
    require(not destroyed and num("gtk_widget_get_mapped",win),"TARGET_NOT_FOUND")
    frame = bounds(win)
    text = contents()
    editor = dict(nodeId="editor",name="Editor",role="textbox",bounds=bounds(view),text=text[:2048],
                  enabled=True,password=False,focused=bool(num("gtk_widget_is_focus",view)),
                  length=len(text),truncated=len(text)>2048,cursor=offset("insert"),anchor=offset("selection_bound"),
                  scrollY=round(amount("value"),2),textSha256=hashlib.sha256(text.encode()).hexdigest())
    button = dict(nodeId="clear",name="Clear",role="button",bounds=bounds(clear),
                  enabled=True,password=False,focused=bool(num("gtk_widget_is_focus",clear)))
    result = dict(launchId=launch,width=frame["width"],height=frame["height"],nodes=[editor,button])
    result["revision"] = hashlib.sha256(pack([sequence,result])).hexdigest()
    return result

def settled(until):
    # GTK may lay out a long buffer and move its insertion mark on later frame ticks.
    # Publish only after both the visible state and adjustment geometry stop changing.
    end = min(until,now()+0.8)
    previous = None
    while now()<end:
        drain()
        current = observe()
        signature = (current["revision"],amount("upper"),amount("page_size"))
        if signature!=previous:
            previous,since = signature,now()
        elif now()-since>=0.08:
            return current
        time.sleep(0.01)
    raise Declined("EFFECT_UNVERIFIED")

def hit(state,x,y):
    for node in state["nodes"]:
        b = node["bounds"]
        if b["x"]<=x<b["x"]+b["width"] and b["y"]<=y<b["y"]+b["height"]:
            return node["nodeId"], x-b["x"], y-b["y"]
    raise Declined("TARGET_NOT_FOUND")

def location(state,x,y):
    name,x,y = hit(state,x,y)
    require(name=="editor","TARGET_NOT_FOUND")
    bx,by = I(),I()
    call("gtk_text_view_window_to_buffer_coords",view,2,x,y,c.byref(bx),c.byref(by))
    it = text_iter()
    call("gtk_text_view_get_iter_at_location",view,it,bx.value,by.value)
    return it

def edit(q):
    kind = q["actionType"]
    key = q.get("key")
    insert = {"Enter":"\n","Tab":"\t","Space":" "}.get(key,q.get("text"))
    if kind=="text" and q.get("nodeId")=="editor":
        call("gtk_text_buffer_set_text",buf,insert.encode(),-1)
        require(contents()==insert,"EFFECT_UNVERIFIED")
    elif kind=="text" or insert is not None:
        text = contents()
        a,b = sorted([offset("insert"),offset("selection_bound")])
        expected = text[:a]+insert+text[b:]
        require(len(expected)<=65536,"LIMIT_EXCEEDED")
        call("gtk_text_buffer_delete_selection",buf,1,1)
        call("gtk_text_buffer_insert_at_cursor",buf,insert.encode(),-1)
        require(contents()==expected,"EFFECT_UNVERIFIED")
    elif key=="Escape":
        it = text_iter()
        call("gtk_text_buffer_get_iter_at_mark",buf,it,ptr("gtk_text_buffer_get_insert",buf))
        call("gtk_text_buffer_place_cursor",buf,it)
    elif key in ("Delete","Backspace"):
        if not num("gtk_text_buffer_delete_selection",buf,1,1):
            if key=="Backspace":
                call("g_signal_emit_by_name",view,b"backspace")
            else:
                call("g_signal_emit_by_name",view,b"delete-from-cursor",0,1)
    else:
        step,count = {"Left":(1,-1),"Right":(1,1),"Up":(3,-1),"Down":(3,1),
                      "Home":(4,-1),"End":(4,1),"PageUp":(7,-1),"PageDown":(7,1)}[key]
        call("g_signal_emit_by_name",view,b"move-cursor",step,count,0)
    call("gtk_text_view_scroll_mark_onscreen",view,ptr("gtk_text_buffer_get_insert",buf))

def act(q,before):
    global sequence
    require(q["revision"]==before["revision"],"STALE_REVISION")
    kind = q["actionType"]
    if kind=="click":
        node = q.get("nodeId") or hit(before,q["x"],q["y"])[0]
        if node=="clear":
            call("gtk_button_clicked",clear)
            require(contents()=="","EFFECT_UNVERIFIED")
        elif "x" in q:
            call("gtk_text_buffer_place_cursor",buf,location(before,q["x"],q["y"]))
        else:
            call("gtk_widget_grab_focus",view)
    elif kind in ("key","text"):
        edit(q)
    elif kind=="drag":
        first = location(before,q["x"],q["y"])
        last = location(before,q["toX"],q["toY"])
        call("gtk_text_buffer_select_range",buf,last,first)
    elif kind=="scroll":
        require(hit(before,q["x"],q["y"])[0]=="editor","TARGET_NOT_FOUND")
        call("gtk_adjustment_set_value",adjustment(),D(amount("value")-q["delta"]*0.4))
    else:
        raise Declined("INVALID_ARGUMENT")
    sequence += 1
    try:
        after = settled(q["until"])
        after.update(applied=True,previousRevision=q["revision"],actionType=kind,changed=before["nodes"]!=after["nodes"])
        return after
    except Exception:
        raise Declined("EFFECT_UNVERIFIED")

def capture(state):
    w,h = state["width"],state["height"]
    require(0<w<=2048 and 0<h<=2048,"CAPTURE_UNAVAILABLE")
    surface = ptr("cairo_image_surface_create",0,w,h)
    cr = ptr("cairo_create",surface)
    try:
        call("gtk_widget_draw",win,cr)
        require(num("cairo_status",cr)==0,"CAPTURE_UNAVAILABLE")
        pixels = ptr("gdk_pixbuf_get_from_surface",surface,0,0,w,h)
    finally:
        call("cairo_destroy",cr)
        call("cairo_surface_destroy",surface)
    try:
        for scale in (1,2,4,8):
            width,height = w//scale,h//scale
            data,size = P(),c.c_size_t()
            img = pixels if scale==1 else ptr("gdk_pixbuf_scale_simple",pixels,width,height,2)
            try:
                ok = num("gdk_pixbuf_save_to_buffer",img,c.byref(data),c.byref(size),b"png",None,None)
                require(ok,"CAPTURE_UNAVAILABLE")
                if size.value<=45000:
                    png = c.string_at(data,size.value)
                    return dict(launchId=launch,revision=state["revision"],mimeType="image/png",width=width,
                                height=height,clientWidth=w,clientHeight=h,base64=base64.b64encode(png).decode(),
                                sha256=hashlib.sha256(png).hexdigest())
            finally:
                if data:
                    call("g_free",data)
                if scale>1:
                    call("g_object_unref",img)
    finally:
        call("g_object_unref",pixels)
    raise Declined("CAPTURE_UNAVAILABLE")

def peer(channel):
    pid,uid,_ = struct.unpack("3i",channel.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
    require(uid==os.getuid() and pid>1,"NOT_OWNED")
    return pid

def status():
    require(not destroyed and num("gtk_widget_get_mapped",win),"TARGET_NOT_FOUND")
    return dict(launchId=launch,app="editor",backend=backend,pid=os.getpid(),owned=True,hasWindow=True)

def handle(q):
    if q["op"]=="gui":
        return status()
    drain()
    require(now()<q["until"],"REQUEST_EXPIRED")
    state = observe()
    if q["op"]=="desktop.observe":
        return state
    if q["op"]=="desktop.capture":
        image = capture(state)
        require(observe()["revision"]==state["revision"],"STALE_REVISION")
        return image
    require(q["op"]=="desktop.act")
    return act(q,state)

def serve(initial,ready,folder):
    global launch,backend,sequence
    launch,backend,sequence = initial["launchId"],initial["backend"],0
    # All descriptors inherited from SSH are detached before the app opens a display.
    os.setsid()
    os.chdir("/")
    os.umask(0o077)
    with open(os.devnull,"r+b") as dev:
        for fd in (0,1,2):
            os.dup2(dev.fileno(),fd)
    signal.alarm(10)
    os.environ.update(GDK_BACKEND="x11",NO_AT_BRIDGE="1",GSETTINGS_BACKEND="memory",GTK_IM_MODULE="simple")
    os.environ["DBUS_SESSION_BUS_ADDRESS"] = "disabled:"
    for name in ("GTK_PATH","GTK_MODULES","WAYLAND_DISPLAY","SESSION_MANAGER"):
        os.environ.pop(name,None)
    server = target = closing = None
    listener = socket.socket(socket.AF_UNIX,socket.SOCK_SEQPACKET)
    try:
        if backend=="xvfb":
            server = start_display(folder,initial.get("xvfbPath"))
        start_editor()
        listener.bind(folder+"/ui")
        listener.listen(2)
        require(now()<initial["until"],"REQUEST_EXPIRED")
        ready.sendall(receipt(initial,status()))
        ready.close()
        end = now()+600
        while not destroyed and now()<end:
            signal.alarm(8)
            drain()
            if destroyed or not select.select([listener],[],[],0.025)[0]:
                continue
            conn,_ = listener.accept()
            conn.settimeout(1)
            try:
                peer(conn)
                q = json.loads(conn.recv(SIZE))
                try:
                    require(q["owner"]==initial["owner"] and q["launchId"]==launch,"NOT_OWNED")
                    require(now()<q["until"],"REQUEST_EXPIRED")
                    if q["op"]=="gui.close":
                        target,closing = conn,q
                        break
                    response = receipt(q,handle(q))
                except Declined as e:
                    response = receipt(q,code=str(e))
                conn.sendall(response)
            except (Declined,ValueError,KeyError,OSError):
                pass
            finally:
                if target is not conn:
                    conn.close()
    except Exception as e:
        if ready.fileno()!=-1:
            ready.sendall(receipt(initial,code=str(e) if isinstance(e,Declined) else "DESKTOP_UNAVAILABLE"))
    finally:
        listener.close()
        if "win" in globals() and not globals().get("destroyed",True):
            call("gtk_widget_destroy",win)
        stop_display(server)
        for name in ("ui","auth"):
            try:
                os.unlink(folder+"/"+name)
            except FileNotFoundError:
                pass
        os.rmdir(folder)
        if closing:
            target.sendall(receipt(closing,dict(launchId=launch,closed=True)))
            target.close()

def owned(folder):
    try:
        s = os.lstat(folder)
        return stat.S_ISDIR(s.st_mode) and s.st_uid==os.getuid() and stat.S_IMODE(s.st_mode)==0o700
    except OSError:
        return False

def budget(q):
    left = q["until"]-now()
    require(left>0,"REQUEST_EXPIRED")
    return left

def launch_editor(q,folder):
    caps = dependencies(q.get("xvfbPath"))
    require("xvfbPath" not in q or caps["xvfb"],"XVFB_PATH_DENIED")
    require(caps["gtk3"] and (caps["xvfb"] or caps["x11"]),"DESKTOP_UNAVAILABLE")
    q["backend"] = "xvfb" if caps["xvfb"] else "x11"
    client,ready = socket.socketpair(socket.AF_UNIX,socket.SOCK_SEQPACKET)
    client.settimeout(budget(q))
    os.umask(0o077)
    os.mkdir(folder,0o700)
    try:
        pid = os.fork()
    except OSError:
        os.rmdir(folder)
        raise Declined("DESKTOP_UNAVAILABLE")
    if not pid:
        client.close()
        try:
            serve(q,ready,folder)
        finally:
            os._exit(0)
    ready.close()
    with client:
        answer = json.loads(client.recv(SIZE))
        if answer["ok"]:
            require(answer["result"]["pid"]==pid,"EFFECT_UNVERIFIED")
        return answer

def exited(pid):
    try:
        with open("/proc/"+str(pid)+"/stat","r") as f:
            return f.read().rsplit(")",1)[1].split()[0]=="Z"
    except FileNotFoundError:
        return True

def contact(q,folder):
    require(owned(folder),"NOT_OWNED")
    with socket.socket(socket.AF_UNIX,socket.SOCK_SEQPACKET) as client:
        client.settimeout(budget(q))
        try:
            client.connect(folder+"/ui")
        except (FileNotFoundError,ConnectionRefusedError):
            raise Declined("NOT_OWNED")
        pid = peer(client)
        client.sendall(pack(q))
        reply = json.loads(client.recv(SIZE))
        require(reply["op"]==q["op"] and reply["nonce"]==q["nonce"],"EFFECT_UNVERIFIED")
        if reply["ok"] and q["op"]=="gui.close":
            while not exited(pid):
                require(now()<q["until"],"EFFECT_UNVERIFIED")
                time.sleep(0.02)
            require(not os.path.lexists(folder),"EFFECT_UNVERIFIED")
            reply["result"]["exited"] = True
        return reply

def main(q):
    if q["op"]=="probe":
        return receipt(q,dependencies(q.get("xvfbPath")))
    prefix = ".avm-ui-"+q["owner"][:24]+"-"
    path = "/tmp/"+prefix
    if q["op"]=="gui.launch":
        with os.scandir("/tmp") as entries:
            require(sum(1 for s in entries if s.name.startswith(prefix) and owned(s.path))<8,"LIMIT_EXCEEDED")
    if q["op"]=="gui":
        if "launchId" in q:
            launches = [q["launchId"]]
        else:
            launches = [s[len(prefix):] for s in os.listdir("/tmp") if s.startswith(prefix)
                        and re.fullmatch(r"[0-9a-f]{32}",s[len(prefix):]) and owned("/tmp/"+s)]
        require(len(launches)<=32,"LIMIT_EXCEEDED")
        rows = []
        for item in launches:
            answer = contact(dict(q,launchId=item),path+item)
            if not answer["ok"]:
                return pack(answer)
            rows.append(answer["result"])
        return receipt(q,dict(launches=rows))
    folder = path+q["launchId"]
    return pack(launch_editor(q,folder) if q["op"]=="gui.launch" else contact(q,folder))

if __name__=="__main__":
    q = json.loads(zlib.decompress(base64.b64decode(sys.argv[1])))
    q["until"] = now()+min(15,q["budget"]/1000.0)
    signal.setitimer(signal.ITIMER_REAL,max(0.05,q["until"]-now()+0.2))
    try:
        answer = main(q)
    except Declined as e:
        answer = receipt(q,code=str(e))
    except Exception:
        answer = receipt(q,code="EFFECT_UNVERIFIED")
    sys.stdout.buffer.write(answer)
`;
const helper="import base64,zlib;exec(zlib.decompress(base64.b64decode(\""+deflateSync(source).toString("base64")+"\")))";
