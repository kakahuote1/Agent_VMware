import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {mkdir,mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";

const root=fileURLToPath(new URL("../",import.meta.url));
const source=await readFile(path.join(root,"scripts","windows-update.cmd"),"utf8");
const windows=process.platform==="win32";
const sha=data=>createHash("sha256").update(data).digest("hex");
const names=["AgentVMware.Bridge.exe","config.example.json","programs.example.json","install.ps1",
  "watchdog.ps1","verify.ps1","README.md","interactive.ps1","update.ps1","upgrade-policy.ps1"];
// The fixture has no deployment paths, real bridge executable, task or network access.
const fixture=`param([switch]$ExistingWin10,[switch]$StartInteractive,[switch]$Plan,[switch]$Rollback)
if (!$ExistingWin10) {throw 'Missing existing layout flag'}
if ($env:PSModulePath -ne [IO.Path]::Combine($PSHOME,'Modules')) {throw 'Foreign module path'}
if ($env:AVM_FIXTURE_ERROR -eq 'plan' -and $Plan) {throw 'fixture preflight error'}
if ($env:AVM_FIXTURE_ERROR -eq 'apply' -and !$Plan) {throw 'fixture switch error'}
Write-Output ('FIXTURE plan='+$Plan.IsPresent+' rollback='+$Rollback.IsPresent+' desktop='+$StartInteractive.IsPresent)
`;

async function sandbox(t){
  const temp=path.join(root,"tmp");
  await mkdir(temp,{recursive:true});
  const work=await mkdtemp(path.join(temp,"windows-update-"));
  assert.equal(path.dirname(work),temp);
  t.after(()=>rm(work,{recursive:true,force:true,maxRetries:4}));
  const dir=path.join(work,"portable 中文 & spaces");
  const media=path.join(dir,"windows-guest");
  const script=path.join(dir,"scripts","windows-update.cmd");
  await mkdir(media,{recursive:true});
  await mkdir(path.dirname(script));
  await writeFile(script,source);
  const files=[];
  for(const name of names){
    const content=name==="update.ps1"?fixture:"inert "+name;
    files.push({name,sha256:sha(content)});
    await writeFile(path.join(media,name),content);
  }
  const manifest=JSON.stringify({version:"1.1.0",protocol:3,interactiveLauncher:true,files});
  await writeFile(path.join(media,"manifest.json"),manifest);
  const pin=sha(manifest);
  function run(options=[],{ok=true,input="",env={},digest=pin}={}){
    const r=spawnSync(path.join(process.env.SystemRoot,"System32","cmd.exe"),
      ["/d","/s","/c","scripts\\windows-update.cmd","-ManifestSha256",digest,...options],
      {cwd:dir,input,encoding:"utf8",windowsHide:true,timeout:20000,
        env:{...process.env,TEMP:work,TMP:work,PSModulePath:path.join(work,"unrelated modules"),...env}});
    assert.ifError(r.error);
    const log=r.stdout+r.stderr;
    assert.equal(r.status,ok?0:1,log);
    return log;
  }
  return {media,script,run};
}

test("Windows updater has one process-only policy branch and no archive or policy persistence",()=>{
  assert.doesNotMatch(source,/Bypass|Expand-Archive|Unblock-File|Invoke-Expression|Start-Process|Register-ScheduledTask/i);
  assert.equal(source.match(/Set-ExecutionPolicy/gi)?.length,1);
  assert.match(source,/if\(!\$explicit\.Count\)\{Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned -Force\}/);
  assert.match(source,/Get-ExecutionPolicy -List/);
  assert.ok(source.length<8000,"Keep the command below the Windows command line limit");
});

test("Windows update isolated plan, confirmation, reversible routing and failure stages",{skip:!windows},async t=>{
  const {run}=await sandbox(t);
  const plan=run();
  assert.match(plan,/FIXTURE plan=True rollback=False desktop=False/);
  assert.doesNotMatch(plan,/FIXTURE plan=False/);
  const preview=run(["-Plan","-Rollback"]);
  assert.match(preview,/FIXTURE plan=True rollback=True desktop=False/);
  const cancelled=run(["-Apply"],{ok:false,input:"no\r\n"});
  assert.match(cancelled,/\[confirmation\]/);
  assert.doesNotMatch(cancelled,/FIXTURE plan=False/);
  const switched=run(["-Apply","-StartInteractive"],{input:"APPLY\r\n"});
  assert.match(switched,/FIXTURE plan=True rollback=False desktop=True[\s\S]*FIXTURE plan=False rollback=False desktop=True/);
  assert.match(run(["-Rollback"],{input:"ROLLBACK\r\n"}),/FIXTURE plan=False rollback=True desktop=False/);
  assert.match(run(["-Plan","-Apply"],{ok:false}),/\[arguments\]/);
  assert.match(run(["-Plan"],{ok:false,env:{AVM_FIXTURE_ERROR:"plan"}}),/\[plan\] fixture preflight error/);
  assert.match(run(["-Apply"],{ok:false,input:"APPLY\r\n",env:{AVM_FIXTURE_ERROR:"apply"}}),/\[APPLY\] fixture switch error/);
});

test("Windows update rejects a bad pin, altered payload or unexpected directory contents before scripts",{skip:!windows},async t=>{
  const {media,run}=await sandbox(t);
  const wrong=run(["-Plan"],{ok:false,digest:"0".repeat(64)});
  assert.match(wrong,/\[manifest\] SHA-256 mismatch/);
  assert.doesNotMatch(wrong,/FIXTURE/);
  await writeFile(path.join(media,"update.ps1"),fixture+"# altered");
  const changed=run(["-Plan"],{ok:false});
  assert.match(changed,/\[media\] SHA-256 mismatch for update.ps1/);
  assert.doesNotMatch(changed,/FIXTURE/);
  await writeFile(path.join(media,"extra.txt"),"inert");
  assert.match(run(["-Plan"],{ok:false}),/\[media\] Expected full Windows/);
});

test("Windows update respects explicit policy and uses RemoteSigned only for an unconfigured process",{skip:!windows},async t=>{
  const {script,run}=await sandbox(t);
  for(const value of ["AllSigned","Restricted"]){
    const denied=run(["-Plan"],{ok:false,env:{PSExecutionPolicyPreference:value}});
    assert.match(denied,/\[policy\] Refusing explicit Process policy/);
    assert.doesNotMatch(denied,/FIXTURE/);
  }
  // Replace only policy I/O in the isolated copy. Never change test-machine policy.
  const sample=source.replace("$policies=@(Get-ExecutionPolicy -List);",
    "$policies=@('MachinePolicy','UserPolicy','Process','CurrentUser','LocalMachine' | ForEach-Object {"+
    "[pscustomobject]@{Scope=$_;ExecutionPolicy=if($_ -eq 'MachinePolicy' -and $env:AVM_FIXTURE_MACHINE){$env:AVM_FIXTURE_MACHINE}else{'Undefined'}}});")
    .replace("Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned -Force","Write-Output 'SIMULATED_PROCESS_SETTING'")
    .replace("$effective=Get-ExecutionPolicy;","$effective='RemoteSigned';");
  await writeFile(script,sample);
  const inherited=run(["-Plan"],{ok:false,env:{AVM_FIXTURE_MACHINE:"Restricted"}});
  assert.match(inherited,/\[policy\] Refusing explicit MachinePolicy/);
  assert.doesNotMatch(inherited,/SIMULATED_PROCESS_SETTING|FIXTURE/);
  const undefinedScopes=run(["-Plan"]);
  assert.match(undefinedScopes,/SIMULATED_PROCESS_SETTING/);
  assert.match(undefinedScopes,/FIXTURE plan=True/);
});
