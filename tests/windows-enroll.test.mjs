import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const script = join(root, 'scripts', 'windows-enroll.ps1')
const windows = process.platform === 'win32'
function sandbox(t) {
  const tmp = join(root, 'tmp')
  mkdirSync(tmp, { recursive: true })
  const work = mkdtempSync(join(tmp, 'windows-enroll-'))
  t.after(() => {
    assert.equal(dirname(work), tmp)
    rmSync(work, { recursive: true, force: true, maxRetries: 3 })
  })
  return work
}
function run(work, text) {
  const code = "$ErrorActionPreference='Stop'\nSet-StrictMode -Version Latest\n" + text
  const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')], {
    cwd: work, encoding: 'utf8', timeout: 15000, windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: work, TEMP: work, TMP: work, TEST_WIZARD: script }
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}

test('enrollment generates a non-exportable server-only user key and keeps privileged steps separate', () => {
  const code = readFileSync(script, 'utf8')
  assert.match(code, /CngExportPolicies\]::None/)
  assert.match(code, /X509Store\]::new\('My','CurrentUser'\)/)
  assert.match(code, /1\.3\.6\.1\.5\.5\.7\.3\.1'/)
  assert.match(code, /IsMachineKey.*IsEphemeral/)
  assert.match(code, /RegisterTaskDefinition\(\$name,\$def,2,\$sid,\$null,3,\$null\)/)
  assert.match(code, /Confirm-EnrollmentCertificate \$store \$pin -Delete/)
  assert.match(code, /if \(!\$admin -or \$identity\.IsSystem\)/)
  assert.match(code, /if \(\$admin -or \$identity\.IsSystem/)
  assert.doesNotMatch(code, /Export-Pfx|\.Export\(|RunAs|ExecutionPolicy|New-SelfSignedCertificate|LocalMachine|Invoke-Expression|Get-Credential|Remove-Item/i)
})

test('PowerShell 5.1 plan checks real fixture hashes and addresses before any account or machine operation', { skip: !windows }, t => {
  const work = sandbox(t)
  const media = join(work, 'media')
  mkdirSync(media)
  const files = ['AgentVMware.Bridge.exe','config.example.json','programs.example.json','README.md',
    'install.ps1','verify.ps1','interactive.ps1','watchdog.ps1','update.ps1','upgrade-policy.ps1'].map(name => {
    const content = Buffer.from("throw 'a plan must never execute the payload " + name + "'")
    writeFileSync(join(media, name), content)
    return { name, sha256: createHash('sha256').update(content).digest('hex') }
  })
  writeFileSync(join(media, 'manifest.json'), JSON.stringify({ version: '1.1.0', protocol: 3, interactiveLauncher: true, files }))
  const output = run(work, String.raw`
$params=@{Action='Plan';Media=(Join-Path $env:LOCALAPPDATA 'media');GuestIPv4='192.168.8.20';HostIPv4='192.168.8.1';ClientSha256=('a'*64)}
$plan=& $env:TEST_WIZARD @params
if ($plan.ClientSha256 -cne ('a'*64) -or $plan.BridgePath -notlike '*\Agent_VMware_v3\1.1.0\AgentVMware.Bridge.exe') {throw 'Unexpected plan'}
if (($plan.PSObject.Properties.Name -join ',') -ne 'ClientSha256,Config,BridgePath,Workspace') {throw 'Unexpected plan fields'}
function Assert-Rejected($Over) {
  $copy=$params.Clone()
  foreach ($key in $Over.Keys) { $copy[$key]=$Over[$key] }
  try { $null=& $env:TEST_WIZARD @copy } catch { return }
  throw 'Expected validation failure'
}
foreach ($ip in '0.0.0.0','127.0.0.1','8.8.8.8','172.32.1.5','10.1','::1','192.168.8.20','192.168.8.01') {
  Assert-Rejected @{HostIPv4=$ip}
}
Assert-Rejected @{GuestIPv4=''}
Assert-Rejected @{ClientSha256='bad'}
Assert-Rejected @{Port=80}
Assert-Rejected @{Media='..\media'}
Assert-Rejected @{Media='\\example\share'}
Set-Content -LiteralPath (Join-Path $params.Media 'install.ps1') -Value 'tampered'
Assert-Rejected @{}
Write-Output 'Offline media PASS'
`)
  assert.match(output, /Offline media PASS/)
  assert.deepEqual(readdirSync(work), ['media'])
})

test('offline fixtures verify narrow firewall and non-elevated current-user task definitions without COM or certificate access', { skip: !windows }, t => {
  const work = sandbox(t)
  const output = run(work, String.raw`
$tokens=$null; $errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($env:TEST_WIZARD,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw $errors[0] }
$only=@('New-EnrollmentSettings','Test-EnrollmentFirewall','New-EnrollmentTask','Test-EnrollmentTask')
foreach ($fn in $ast.EndBlock.Statements) {
  if ($fn -is [Management.Automation.Language.FunctionDefinitionAst] -and $fn.Name -in $only) {
    . ([scriptblock]::Create($fn.Extent.Text))
  }
}
function Assert-Blocked([scriptblock]$Check) {
  try { & $Check } catch { return }
  throw 'Expected fixture to be refused'
}
$GuestIPv4='10.1.1.20'; $HostIPv4='10.1.1.1'; $Port=30443; $ClientSha256='A'*64
$EnableDiagnostics=$false; $EnableNotepad=$false
$settings=New-EnrollmentSettings $env:LOCALAPPDATA ('b'*64)
if ($settings.apps.Count -or $settings.programs.Count -or $settings.version -ne 3 -or
    $settings.bindAddress -ne $GuestIPv4 -or $settings.allowedPeer -ne $HostIPv4 -or $settings.clientSha256 -cne ('a'*64)) {throw 'Default capabilities'}
Assert-Blocked {New-EnrollmentSettings $env:LOCALAPPDATA ('a'*64)}
$EnableDiagnostics=$true; $EnableNotepad=$true
$settings=New-EnrollmentSettings $env:LOCALAPPDATA ('b'*64)
if ($settings.programs.Count -ne 5 -or $settings.apps.Count -ne 1 -or !$settings.apps.notepad.allowDesktop) {throw 'Explicit capabilities'}
$exe='C:\test dir\AgentVMware.Bridge.exe'; $config='C:\test dir\bridge.json'
$rule=@{ApplicationName=$exe;Protocol=6;LocalPorts='30443';Direction=1;Action=1;EdgeTraversal=$false;Enabled=$true;
        LocalAddresses=$GuestIPv4;RemoteAddresses=($HostIPv4+'/255.255.255.255')}
Test-EnrollmentFirewall $rule $exe
foreach ($wrong in @(@{RemoteAddresses='*'},@{LocalAddresses='*'},@{Protocol=17},@{LocalPorts='30443,80'},@{Direction=2},
    @{EdgeTraversal=$true},@{ApplicationName='other.exe'},@{Enabled=$false})) {
  $bad=$rule.Clone()
  foreach ($field in $wrong.Keys) { $bad[$field]=$wrong[$field] }
  Assert-Blocked {Test-EnrollmentFirewall $bad $exe}
}
function New-FakeCollection {
  $collection=[pscustomobject]@{Count=1;Record=$null}
  $collection | Add-Member ScriptMethod Create {param($kind) $this.Record=@{Type=$kind};return $this.Record}
  $collection | Add-Member ScriptMethod Item {param($i) if($i -ne 1){throw 'Invalid index'};return $this.Record}
  return $collection
}
$scheduler=[pscustomobject]@{}
$scheduler | Add-Member ScriptMethod NewTask {param($flags)
  return @{Principal=@{};Settings=@{};Actions=(New-FakeCollection);Triggers=(New-FakeCollection)}
}
foreach ($mode in 'serve','gui') {
  $def=New-EnrollmentTask $scheduler 'S-1-5-21-test' $mode $exe $config
  $task=@{Definition=$def}
  $check={Test-EnrollmentTask $task 'S-1-5-21-test' $mode $exe $config 'VM\user'}
  & $check
  $def.Principal.RunLevel=1; Assert-Blocked $check; $def.Principal.RunLevel=0
  $def.Principal.LogonType=5; Assert-Blocked $check; $def.Principal.LogonType=3
  $def.Triggers.Record.UserId='other'; Assert-Blocked $check; $def.Triggers.Record.UserId='S-1-5-21-test'
  $def.Actions.Record.Arguments+=' extra'; Assert-Blocked $check
}
Write-Output 'Offline policy PASS'
`)
  assert.match(output, /Offline policy PASS/)
})
