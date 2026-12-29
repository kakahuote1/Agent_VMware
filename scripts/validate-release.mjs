// Verify both archives in a clean location. Unit fixtures are copied only after portable self-validation.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync,readFileSync,mkdirSync,rmSync,copyFileSync,existsSync,readdirSync} from "node:fs";
import {resolve,dirname,join,basename} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
const root=resolve(dirname(fileURLToPath(import.meta.url)),".."),version=JSON.parse(readFileSync(join(root,"package.json"))).version;
const scratch=resolve(process.argv[2]??join(root,"tmp"));
mkdirSync(scratch,{recursive:true});
const work=mkdtempSync(join(scratch,"release-"));
const portable=join(work,"解压 测试"),source=join(work,"source"),node=join(portable,"runtime","node.exe");
const run=(cmd,args,cwd,extra={},timeout=120000)=>execFileSync(cmd,args,{cwd,windowsHide:true,stdio:"inherit",timeout,env:{...process.env,NODE_NO_WARNINGS:"1",...extra}});
try{
  const sums=readFileSync(join(root,"release/SHA256SUMS.txt"),"utf8").trim().split(/\r?\n/);
  for(const [label,dir] of [["win-x64",portable],["source",source]]){
    const filename="Agent_VMware-"+version+"-"+label+".zip";
    const zip=join(root,"release",filename);
    const sha=createHash("sha256").update(readFileSync(zip)).digest("hex");
    assert(sums.includes(sha+"  "+filename),"Unmatched release archive hash");
    mkdirSync(dir);run("tar.exe",["-xf",zip,"-C",dir],work);
    run(node,["scripts/check-package.mjs"],dir);
  }
  run(node,["--test","--test-reporter=spec","tests/stdio.test.mjs"],portable);
  run("powershell.exe",["-NoProfile","-NonInteractive","-File","windows-guest/install.ps1","-VerifyMedia"],portable);
  // Reconstruct TypeScript from the exact source archive and compare every shipped JS byte.
  const cache=process.env.AGENT_VMWARE_BUILD_CACHE??join(root,"tmp","npm-cache");
  const npm=join(dirname(process.execPath),"node_modules/npm/bin/npm-cli.js");
  run(node,[npm,"ci","--no-audit","--no-fund","--ignore-scripts","--offline","--cache",cache],source);
  run(node,["node_modules/typescript/bin/tsc","-p","tsconfig.json"],source);
  run(node,["native/build.mjs"],source);
  const manifest=JSON.parse(readFileSync(join(portable,"manifest.json")));
  assert(manifest.files["dist/vix-power.exe"]);
  let count=0;
  for(const [name,hash] of Object.entries(manifest.files))if(name.startsWith("dist/")){
    assert.equal(createHash("sha256").update(readFileSync(join(source,name))).digest("hex"),hash,name);count++;
  }
  assert(count>10);console.log(count+" JavaScript and native files match an offline source rebuild");
  // Tests can resolve their own dev-only SSH fixture library, not production modules.
  function copyTree(from,to) {
    mkdirSync(to,{recursive:true});
    for(const item of readdirSync(from,{withFileTypes:true})){
      const a=join(from,item.name),b=join(to,item.name);
      if(item.isDirectory())copyTree(a,b);
      else {assert(item.isFile(),a);copyFileSync(a,b);}
    }
  }
  copyTree(join(source,"guest"),join(portable,"guest"));
  copyTree(join(source,"native"),join(portable,"native"));
  // A portable build already has tests/stdio.test.mjs. Copy files individually so
  // runtimes which skip an existing cpSync destination cannot skip the other fixtures.
  for(const name of readdirSync(join(source,"tests"))) {
    if(name==="stdio.test.mjs")continue;
    copyFileSync(join(source,"tests",name),join(portable,"tests",name));
  }
  for(const name of ["ssh2","asn1","bcrypt-pbkdf","safer-buffer","tweetnacl"]){
    if(existsSync(join(source,"node_modules",name)))copyTree(join(source,"node_modules",name),join(portable,"tests/node_modules",name));
  }
  assert(existsSync(join(portable,"tests/node_modules/ssh2/package.json")));
  assert(existsSync(join(portable,"guest/windows/Bridge.cs")));
  const tests=readdirSync(join(source,"tests")).filter(n=>n.endsWith(".test.mjs")).sort();
  assert(tests.length>=12 && tests.includes("bridge-ready.test.mjs") && tests.includes("mcp-result.test.mjs"),"Incomplete regression suite");
  const files=tests.map(n=>join("tests",n));
  for(const file of files)assert(existsSync(join(portable,file)),file);
  console.log("Running installed suite",files);
  const output=execFileSync(node,["--test","--test-timeout=120000","--test-concurrency=1","--test-reporter=tap",...files],{
    cwd:portable,timeout:240000,windowsHide:true,encoding:"utf8",env:{...process.env,NODE_NO_WARNINGS:"1"}
  });
  console.log(output);
  const passed=Number(output.match(/^# pass (\d+)/m)?.[1]);
  assert(passed>=(process.env.AGENT_VMWARE_TEST_LOOPBACK==="1"?108:105),"Incomplete installed package validation, passed "+passed);
  if(process.env.AGENT_VMWARE_TEST_LOOPBACK==="1")assert.match(output,/^# skipped 0\r?$/m);
}finally{
  if(dirname(work)===scratch&&basename(work).startsWith("release-"))rmSync(work,{recursive:true,force:true,maxRetries:4});
}
