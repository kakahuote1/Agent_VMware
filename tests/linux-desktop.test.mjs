import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {inflateSync} from "node:zlib";
import {chmod,copyFile,link,mkdir,mkdtemp,rm,symlink,unlink,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {Fault} from "../dist/common.js";
import {linuxDesktop,probeLinuxDesktop} from "../dist/guest/linux-desktop.js";

const deadline=()=>({deadline:Date.now()+20000});
const base={sessionId:"session1",expectedIdentity:"a".repeat(64)};
const windowRef={...base,launchId:"e".repeat(32)};
const target={...windowRef,revision:"1".repeat(64)};
const fail=code=>e=>e instanceof Fault&&e.code===code;
function decode(program,argv){
  assert.equal(program,"/usr/bin/python3");
  assert.equal(argv.length,5);
  assert.deepEqual(argv.slice(0,3),["-I","-S","-c"]);
  assert.ok(argv.join(" ").length<30000);
  return JSON.parse(inflateSync(Buffer.from(argv[4],"base64")));
}
function reply(q,result,code){
  return {exitCode:0,truncated:false,stdout:JSON.stringify({op:q.op,nonce:q.nonce,ok:!code,code,result})};
}
const adapter=answer=>async(program,argv,ctx)=>{
  const q=decode(program,argv);
  await ctx.beforeDispatch?.();
  return answer(q,argv,ctx);
};
const snapshot=q=>({launchId:q.launchId,revision:"2".repeat(64),width:640,height:400,nodes:[
  {nodeId:"editor",role:"textbox",name:"Editor",bounds:{x:0,y:0,width:640,height:360}},
  {nodeId:"clear",role:"button",name:"Clear",bounds:{x:0,y:366,width:640,height:34}}
]});

test("Linux desktop probes expose dependency-specific capabilities without dispatching a change",async()=>{
  const ctx={...deadline(),beforeDispatch:()=>assert.fail("read dispatched a change")};
  for(const [gtk3,xvfb,x11,backend] of [[true,true,false,"xvfb"],[true,false,true,"x11"],[true,false,false,"none"],[false,true,true,"none"]]){
    const r=await probeLinuxDesktop(ctx,adapter(q=>reply(q,{python3:true,gtk3,xvfb,x11})));
    assert.equal(r.backend,backend);
    assert.deepEqual(r.apps,backend==="none"?[]:["editor"]);
    assert.equal(r.capabilities.includes("desktop.act"),backend!=="none");
  }
  const absent=async()=>{throw new Fault("GUEST_FAILED","missing",{exitCode:127})};
  assert.equal((await probeLinuxDesktop(ctx,absent)).available,false);
  await assert.rejects(linuxDesktop("gui.launch",{...base,app:"editor"},deadline(),absent),fail("DESKTOP_UNAVAILABLE"));
  await assert.rejects(probeLinuxDesktop(ctx,async()=>{throw new Fault("TIMEOUT","expired")}),fail("TIMEOUT"));
});

test("Xvfb overrides come only from the enrolled profile and cannot fall back to a shared display",async()=>{
  const path="/tmp/owned-tools/usr/bin/Xvfb";
  const no=async()=>assert.fail("invalid profile reached SSH");
  for(const invalid of ["","Xvfb","/tmp/Xvfb","/var/tmp/Xvfb","/tmp/a/../Xvfb","/tmp//Xvfb","/tmp/./Xvfb",
    "/tmp/path/Xvfb\n","/tmp/other/tool","/tmp/a\\b/Xvfb","/tmp/a b/Xvfb","/tmp/"+"x".repeat(256)+"/Xvfb"]){
    await assert.rejects(probeLinuxDesktop(deadline(),no,invalid),fail("XVFB_PATH_DENIED"));
    await assert.rejects(linuxDesktop("gui.launch",{...base,app:"editor"},deadline(),no,invalid),fail("XVFB_PATH_DENIED"));
  }
  const denied=await probeLinuxDesktop(deadline(),adapter(q=>{
    assert.equal(q.xvfbPath,path);
    return reply(q,{python3:true,gtk3:true,xvfb:false,x11:false});
  }),path);
  assert.equal(denied.available,false);
  assert.equal(denied.reason,"XVFB_PATH_DENIED");
  assert.deepEqual(denied.capabilities,[]);
  await assert.rejects(probeLinuxDesktop(deadline(),adapter(q=>reply(q,{python3:true,gtk3:true,xvfb:false,x11:true})),path),fail("PROTOCOL_ERROR"));
  const input={...base,app:"editor",xvfbPath:"/tmp/untrusted/Xvfb"};
  const launch=(profile,backend)=>linuxDesktop("gui.launch",input,deadline(),adapter((q,argv)=>{
    assert.equal(q.xvfbPath,profile);
    assert.equal(argv[3].includes(path),false);
    return reply(q,{launchId:q.launchId,pid:42,owned:true,app:"editor",backend,hasWindow:true});
  }),profile);
  assert.equal((await launch(undefined,"x11")).backend,"x11");
  assert.equal((await launch(path,"xvfb")).backend,"xvfb");
  await assert.rejects(launch(path,"x11"),fail("EFFECT_UNVERIFIED"));
});

test("Linux desktop keeps one fixed program, isolates sessions and forwards only the action",async()=>{
  const calls=[];
  let changes=0;
  const ctx={...deadline(),beforeDispatch:()=>changes++};
  const run=adapter((q,argv)=>{
    calls.push({q,source:argv[3]});
    if(q.op==="gui.launch")return reply(q,{launchId:q.launchId,pid:42,owned:true,app:"editor",backend:"xvfb",hasWindow:true});
    if(q.op==="gui")return reply(q,{launches:[]});
    if(q.op==="gui.close")return reply(q,{launchId:q.launchId,closed:true,exited:true});
    if(q.op==="desktop.observe")return reply(q,snapshot(q));
    return reply(q,{...snapshot(q),actionType:q.actionType,previousRevision:q.revision,changed:true,applied:true});
  });
  const launched=await linuxDesktop("gui.launch",{...base,app:"editor"},ctx,run);
  assert.match(launched.launchId,/^[0-9a-f]{32}$/);
  await linuxDesktop("gui",base,ctx,run);
  await linuxDesktop("desktop.observe",windowRef,ctx,run);
  await linuxDesktop("gui",{...base,sessionId:"other"},ctx,run);
  await linuxDesktop("gui",{...base,expectedIdentity:"c".repeat(64)},ctx,run);
  assert.equal(changes,1);
  assert.equal(calls[0].q.owner,calls[2].q.owner);
  assert.notEqual(calls[1].q.owner,calls[3].q.owner);
  assert.notEqual(calls[1].q.owner,calls[4].q.owner);
  const text="中文 ' \" \n $(unused) 📝";
  const actions=[
    {actionType:"text",text,nodeId:"editor"},{actionType:"text",text:"汉".repeat(4096)},
    {actionType:"click",nodeId:"clear"},{actionType:"click",x:1,y:2},
    {actionType:"key",key:"Enter"},{actionType:"drag",x:4,y:6,toX:7,toY:8},
    {actionType:"scroll",x:4,y:6,delta:-1200}
  ];
  for(const action of actions){
    const result=await linuxDesktop("desktop.act",{...target,...action,program:"untrusted",argv:["x"],display:":9"},ctx,run);
    assert.equal(result.verified,true);
    assert.equal(result.nodes,undefined);
    assert.equal(calls.at(-1).q.program,undefined);
    assert.equal(calls.at(-1).q.display,undefined);
    assert.equal(calls.at(-1).q.text,action.text);
  }
  await linuxDesktop("gui.close",windowRef,ctx,run);
  assert.equal(changes,2+actions.length);
  assert.equal(new Set(calls.map(v=>v.source)).size,1);
  assert.equal(calls[0].source.includes(text),false);
  assert.equal(new Set(calls.map(v=>v.q.nonce)).size,calls.length);
});

test("Linux desktop rejects unowned targets, mixed parameters and oversized input before dispatch",async()=>{
  const no=async()=>assert.fail("unexpected dispatch");
  for(const extra of [
    {actionType:"text",text:"x",nodeId:"clear"},{actionType:"text",text:"\0"},{actionType:"text",text:"\ud800"},
    {actionType:"text",text:"a".repeat(4097)},{actionType:"key",key:"Alt+Tab"},{actionType:"key",key:"Enter",x:0},
    {actionType:"click",nodeId:"clear",x:1,y:1},{actionType:"click",x:1},{actionType:"click",x:-1,y:1},
    {actionType:"drag",x:1,y:1,toX:1,toY:1},{actionType:"scroll",x:1,y:1,delta:0},
    {actionType:"scroll",x:1,y:1,delta:1201},{actionType:"click",nodeId:"root"},{actionType:"other"}
  ])await assert.rejects(linuxDesktop("desktop.act",{...target,...extra},deadline(),no),fail("INVALID_ARGUMENT"));
  await assert.rejects(linuxDesktop("gui.launch",{...base,app:"terminal"},deadline(),no),fail("PROGRAM_DENIED"));
  await assert.rejects(linuxDesktop("desktop.capture",{...base,launchId:"../x"},deadline(),no),fail("INVALID_ARGUMENT"));
  await assert.rejects(linuxDesktop("gui",base,{deadline:0},no),fail("TIMEOUT"));
  await assert.rejects(linuxDesktop("gui.close",windowRef,{...deadline(),beforeDispatch:()=>{throw new Fault("APPROVAL_REQUIRED","")}},
    adapter(()=>assert.fail("approval bypassed"))),fail("APPROVAL_REQUIRED"));
});

test("Linux desktop requires matching replies and confirmed exit, and never replays ambiguous writes",async()=>{
  for(const code of ["NOT_OWNED","STALE_REVISION","REQUEST_EXPIRED","TARGET_NOT_FOUND"]){
    await assert.rejects(linuxDesktop("desktop.act",{...target,actionType:"key",key:"Tab"},deadline(),
      adapter(q=>reply(q,null,code))),fail(code));
  }
  for(const answer of [
    q=>reply(q,{launchId:q.launchId,closed:true}),q=>reply(q,{launchId:"e".repeat(31),closed:true,exited:true}),
    q=>reply({...q,nonce:"wrong"},{launchId:q.launchId,closed:true,exited:true}),
    q=>({...reply(q,{}),truncated:true}),()=>({exitCode:0,stdout:"{"}),q=>reply(q,null,"EFFECT_UNVERIFIED")
  ]){
    let count=0;
    await assert.rejects(linuxDesktop("gui.close",windowRef,deadline(),adapter(q=>{count++;return answer(q)})),fail("EFFECT_UNVERIFIED"));
    assert.equal(count,1);
  }
  await assert.rejects(linuxDesktop("desktop.observe",windowRef,deadline(),
    adapter(q=>reply(q,{...snapshot(q),width:1}))),fail("PROTOCOL_ERROR"));
});

test("Linux desktop validates PNG size, geometry and digest",async()=>{
  const base64="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const sha256=createHash("sha256").update(Buffer.from(base64,"base64")).digest("hex");
  const image={launchId:target.launchId,revision:target.revision,width:1,height:1,clientWidth:2,clientHeight:2,
    mimeType:"image/png",base64,sha256};
  const capture=patch=>linuxDesktop("desktop.capture",windowRef,deadline(),adapter(q=>reply(q,{...image,...patch})));
  assert.equal((await capture({})).sha256,sha256);
  for(const patch of [{sha256:"b".repeat(64)},{width:2},{base64:""},{clientWidth:0}]){
    await assert.rejects(capture(patch),fail("PROTOCOL_ERROR"));
  }
});

test("Linux helper parses under isolated Python and rejects stale and out-of-window input before GTK",async t=>{
  let source;
  await probeLinuxDesktop(deadline(),adapter((q,argv)=>{
    const payload=argv[3].match(/"([A-Za-z0-9+/=]+)"/)[1];
    source=inflateSync(Buffer.from(payload,"base64")).toString();
    return reply(q,{python3:true,gtk3:false,xvfb:false,x11:false});
  }));
  const code=[
    "import sys",
    "ns={'__name__':'offline'}",
    "exec(compile(sys.stdin.buffer.read(),'linux-desktop','exec'),ns)",
    "import stat, types",
    "def valid(mode,owner=42,n=1,leaf=True,shared=False):",
    " info=types.SimpleNamespace(st_mode=mode,st_uid=owner,st_nlink=n)",
    " return ns['trusted_entry'](info,42,leaf,shared)",
    "assert valid(stat.S_IFREG|0o700) and valid(stat.S_IFREG|0o755,owner=0)",
    "assert not valid(stat.S_IFREG|0o755,owner=41) and not valid(stat.S_IFREG|0o755,n=2)",
    "for mode in [0o775,0o757,0o600,0o4755,0o2755]: assert not valid(stat.S_IFREG|mode)",
    "for mode in [stat.S_IFLNK,stat.S_IFDIR,stat.S_IFIFO,stat.S_IFCHR]: assert not valid(mode|0o755)",
    "assert valid(stat.S_IFDIR|0o700,leaf=False)",
    "assert valid(stat.S_IFDIR|0o1777,leaf=False,shared=True,owner=0)",
    "assert not valid(stat.S_IFDIR|0o1777,leaf=False,shared=False,owner=0)",
    "assert not valid(stat.S_IFDIR|0o1777,leaf=False,shared=True,owner=41)",
    "assert not valid(stat.S_IFDIR|0o0777,leaf=False,shared=True,owner=0)",
    "assert not valid(stat.S_IFLNK|0o700,leaf=False)",
    "s={'revision':'new','nodes':[{'nodeId':'editor','bounds':dict(x=0,y=0,width=640,height=360)}]}",
    "assert ns['hit'](s,639,359)==('editor',639,359)",
    "for f,code in [(lambda: ns['act']({'revision':'old'},s),'STALE_REVISION'), (lambda:ns['hit'](s,640,0),'TARGET_NOT_FOUND'),(lambda:ns['pack']('x'*65536),'LIMIT_EXCEEDED')]:",
    " try: f()",
    " except ns['Declined'] as e: assert str(e)==code",
    " else: raise AssertionError(code)"
  ].join("\n");
  const p=spawnSync(process.platform==="win32"?"python":"python3",["-I","-S","-c",code],{
    timeout:6000,killSignal:"SIGKILL",windowsHide:true,maxBuffer:65536,input:source,encoding:"utf8"
  });
  if(p.error?.code==="ENOENT")return t.skip("Python 3 is absent");
  assert.equal(p.status,0,p.stderr||String(p.error));
});


// Explicit opt-in for a disposable Linux test environment. Remove the display variables even
// when the machine has a graphical session. The test must use the helper's private Xvfb.
test("Linux native editor, PNG, actions and confirmed Xvfb teardown",{
  skip:process.platform!=="linux"||process.env.AGENT_VMWARE_TEST_XVFB!=="1",timeout:60000
},async t=>{
  const run=async(program,argv,ctx)=>{
    const env={PATH:"/usr/bin:/bin",LANG:"C.UTF-8",HOME:process.env.HOME};
    await ctx.beforeDispatch?.();
    const p=spawnSync(program,argv,{env,encoding:"utf8",timeout:17000,killSignal:"SIGKILL",maxBuffer:65536});
    assert.equal(p.status,0,p.stderr||String(p.error));
    return {exitCode:p.status,stdout:p.stdout,truncated:false};
  };
  await mkdir("tmp",{recursive:true});
  const root=await mkdtemp(resolve("tmp","avm-xvfb-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const tools=join(root,"tools"),path=join(tools,"Xvfb"),other=join(root,"other");
  await mkdir(tools,{mode:0o700});
  const rejectPath=async value=>{
    const result=await probeLinuxDesktop(deadline(),run,value);
    assert.equal(result.available,false);
    assert.equal(result.reason,"XVFB_PATH_DENIED");
    await assert.rejects(linuxDesktop("gui.launch",{...base,app:"editor"},deadline(),run,value),fail("XVFB_PATH_DENIED"));
  };
  await rejectPath(path);
  await writeFile(path,"#!/bin/sh\nexit 1\n",{mode:0o700});
  await rejectPath(path);
  await unlink(path);
  const binary=process.env.AGENT_VMWARE_TEST_XVFB_PATH||"/usr/bin/Xvfb";
  await symlink(binary,path);
  await rejectPath(path);
  await unlink(path);
  await copyFile(binary,path);
  await chmod(path,0o700);
  await link(path,other);
  await rejectPath(path);
  await unlink(other);
  await symlink(tools,other);
  await rejectPath(join(other,"Xvfb"));
  await chmod(path,0o720);
  await rejectPath(path);
  await chmod(path,0o700);
  await chmod(tools,0o702);
  await rejectPath(path);
  await chmod(tools,0o700);
  assert.equal((await probeLinuxDesktop(deadline(),run,path)).backend,"xvfb");
  const launch=await linuxDesktop("gui.launch",{...base,app:"editor"},deadline(),run,path);
  const ref={...base,launchId:launch.launchId};
  const inspect=()=>linuxDesktop("desktop.observe",ref,deadline(),run);
  const act=async action=>linuxDesktop("desktop.act",{...ref,revision:(await inspect()).revision,...action},deadline(),run);
  try {
    assert.equal(launch.backend,"xvfb");
    assert.equal((await linuxDesktop("gui",ref,deadline(),run)).launches[0].pid,launch.pid);
    await assert.rejects(linuxDesktop("gui.close",{...ref,sessionId:"unrelated"},deadline(),run),fail("NOT_OWNED"));
    const before=await inspect();
    await act({actionType:"text",nodeId:"editor",text:"Hello 中文"});
    assert.equal((await inspect()).nodes[0].text,"Hello 中文");
    await assert.rejects(linuxDesktop("desktop.act",{...ref,revision:before.revision,actionType:"click",nodeId:"clear"},deadline(),run),fail("STALE_REVISION"));
    await act({actionType:"key",key:"Enter"});
    assert.equal((await inspect()).nodes[0].text,"Hello 中文\n");
    await act({actionType:"click",x:1,y:2});
    await act({actionType:"drag",x:1,y:2,toX:40,toY:2});
    const selected=(await inspect()).nodes[0];
    assert.notEqual(selected.cursor,selected.anchor);
    const filled=await act({actionType:"text",nodeId:"editor",text:"scroll\n".repeat(100)});
    const beforeScroll=await inspect();
    assert.equal(beforeScroll.revision,filled.revision,"the long-text receipt must include final scrolling");
    const delta=beforeScroll.nodes[0].scrollY>0?240:-240;
    const scrolled=await linuxDesktop("desktop.act",{...ref,revision:filled.revision,actionType:"scroll",x:1,y:2,delta},deadline(),run);
    const afterScroll=await inspect();
    assert.equal(afterScroll.revision,scrolled.revision);
    assert.notEqual(afterScroll.nodes[0].scrollY,beforeScroll.nodes[0].scrollY);
    await assert.rejects(linuxDesktop("desktop.act",{...ref,revision:filled.revision,actionType:"scroll",x:1,y:2,delta},deadline(),run),fail("STALE_REVISION"));
    const image=await linuxDesktop("desktop.capture",ref,deadline(),run);
    assert.ok(image.bytes>100&&image.bytes<=45000);
    await act({actionType:"click",nodeId:"clear"});
    assert.equal((await inspect()).nodes[0].text,"");
  } finally {
    const closed=await linuxDesktop("gui.close",ref,deadline(),run);
    assert.equal(closed.exited,true);
  }
  await assert.rejects(inspect(),fail("NOT_OWNED"));
});

