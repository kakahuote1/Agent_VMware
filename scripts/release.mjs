import {mkdtempSync,readFileSync,writeFileSync,copyFileSync,cpSync,mkdirSync,rmSync,readdirSync,existsSync,statSync,renameSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {join,dirname,resolve,basename} from "node:path";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {inventory} from "./check-package.mjs";
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
process.chdir(root);
const runtime=dirname(process.execPath),exe=process.execPath;
assert.equal(process.platform,"win32");assert.equal(process.arch,"x64");
assert(existsSync(join(runtime,"LICENSE")),"Require official portable Node distribution including LICENSE");
const {version}=JSON.parse(readFileSync("package.json","utf8"));
const out=resolve("release"),temp=resolve("tmp");
mkdirSync(out,{recursive:true});mkdirSync(temp,{recursive:true});
const work=mkdtempSync(join(temp,"build-"));
const stage=join(work,"portable"),src=join(work,"source"),guest=join(stage,"windows-guest");
const node=join(stage,"runtime","node.exe");
const run=(command,args,cwd=root,timeout=120000)=>{
  const r=spawnSync(command,args,{cwd,windowsHide:true,timeout,stdio:"inherit",env:{...process.env,TMP:work,TEMP:work,NODE_NO_WARNINGS:"1"}});
  if(r.error||r.status!==0)throw r.error||new Error("Failed "+basename(command)+" "+r.status);
};
function put(dir,list){
  for(const file of list)cpSync(join(root,file),join(dir,file),{recursive:true,filter:f=>!["tmp","bin","obj",".git","node_modules"].includes(basename(f))});
}
function text(file,s){writeFileSync(file,s.replace(/\r?\n/g,"\r\n"));}
try{
  const compile=join(root,"node_modules","typescript","bin","tsc");
  run(exe,[compile,"-p","tsconfig.json","--outDir",join(stage,"dist")]);
  put(stage,["package.json","package-lock.json","README.md","docs","examples","scripts/check-package.mjs","scripts/mcp-result.mjs","scripts/windows-enroll.ps1","scripts/windows-update.cmd","scripts/windows-preflight.cmd","tests/stdio.test.mjs"]);
  put(src,["package.json","package-lock.json","tsconfig.json","README.md","docs","examples","src","native","scripts","tests","guest",".gitignore"]);
  run(exe,["native/build.mjs"]);
  copyFileSync(join(root,"dist","vix-power.exe"),join(stage,"dist","vix-power.exe"));
  run(join(stage,"dist","vix-power.exe"),["--self-test"],stage);
  const npm=join(runtime,"node_modules/npm/bin/npm-cli.js");
  run(exe,[npm,"ci","--omit=dev","--no-fund","--no-audit","--ignore-scripts","--no-bin-links","--offline","--cache",process.env.AGENT_VMWARE_BUILD_CACHE??join(temp,"npm-cache")],stage);
  mkdirSync(dirname(node),{recursive:true});
  copyFileSync(exe,node);
  copyFileSync(join(runtime,"LICENSE"),join(stage,"runtime","LICENSE"));
  run("powershell.exe",["-NoLogo","-NoProfile","-NonInteractive","-File",join(root,"guest/windows/build.ps1"),"-OutDir",guest]);
  text(join(stage,"agent-vmware.cmd"),'@echo off\nsetlocal\n"%~dp0runtime\\node.exe" --disable-warning=ExperimentalWarning "%~dp0dist\\cli.js" %*\nexit /b %errorlevel%\n');
  text(join(stage,"verify.cmd"),'@echo off\nsetlocal\npushd "%~dp0" || exit /b 1\n"runtime\\node.exe" scripts\\check-package.mjs || exit /b 1\n"runtime\\node.exe" --disable-warning=ExperimentalWarning --test --test-timeout=30000 tests\\stdio.test.mjs\nset R=%errorlevel%\npopd\nexit /b %R%\n');
  const names=[];
  for(const [label,folder] of [["win-x64",stage],["source",src]]){
    const files=inventory(folder);
    for(const [file] of Object.entries(files)){
      assert(!/(^|\/)(machines\.json|state\.db.*|\.env|id_rsa.*|\.npmrc|[^/]+\.(pfx|key|vmx|vmss|vmsd|vmdk|log))$/i.test(file),"private data: "+file);
      if(!file.startsWith("node_modules/")&&!file.startsWith("runtime/")&&/\.(ts|mjs|js|json|md|ps1|cs|txt)$/i.test(file)){
        const body=readFileSync(join(folder,file),"utf8");
        assert(!/-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|C:\\+Users\\+lenovo|E:\\+vmware_disk/i.test(body),"machine data: "+file);
      }
    }
    writeFileSync(join(folder,"manifest.json"),JSON.stringify({product:"Agent_VMware",version,edition:label,runtime:process.version,files},null,2)+"\n");
    if(label==="win-x64")run(node,["scripts/check-package.mjs"],stage);
    const name="Agent_VMware-"+version+"-"+label+".zip";
    const archive=join(work,name);
    run("tar.exe",["-a","-cf",archive,"-C",folder,"."]);
    assert(statSync(archive).size>50000);
    const sha=createHash("sha256").update(readFileSync(archive)).digest("hex");
    names.push({name,sha});
  }
  const list="SHA256SUMS.txt";
  writeFileSync(join(work,list),names.map(x=>x.sha+"  "+x.name+"\n").join(""));
  for(const name of [...names.map(x=>x.name),list])renameSync(join(work,name),join(out,name));
  console.log(names);
}finally{
  if(dirname(work)===temp&&basename(work).startsWith("build-"))rmSync(work,{recursive:true,force:true,maxRetries:5});
}
