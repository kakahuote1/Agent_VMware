#requires -Version 5.1
[CmdletBinding(SupportsShouldProcess=$true,ConfirmImpact='High')]
param(
    [ValidateSet('Plan','Install','Start','Uninstall','AllowFirewall','RemoveFirewall')][string]$Action='Plan',
    [string]$Media, [string]$HostIPv4, [string]$GuestIPv4,
    [ValidateRange(1024,65535)][int]$Port=30443,
    [string]$ClientSha256, [string]$ServerSha256, [string]$BridgePath,
    [switch]$EnableNotepad, [switch]$EnableDiagnostics
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest

function Test-EnrollmentAddress([string]$Address) {
    $ip=$null
    if (![Net.IPAddress]::TryParse($Address,[ref]$ip) -or $ip.ToString() -cne $Address -or
        $Address -notmatch '^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)') { throw 'Expected a canonical private IPv4 address.' }
}
function Assert-EnrollmentPath([string]$File) {
    if ($File -notmatch '^[A-Za-z]:\\[^:/"%*?<>\x00-\x1f]+$' -or $File -ne [IO.Path]::GetFullPath($File) -or
        $File -match '[ .](\\|$)') { throw 'Use an absolute, unredirected local path.' }
    $current=$File
    while ($current.Length -gt 3) {
        $item=Get-Item -LiteralPath $current -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked enrollment paths are not supported.' }
        $current=[IO.Path]::GetDirectoryName($current)
    }
}
function Get-EnrollmentPin($Certificate) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($Certificate.RawData)).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
function Test-EnrollmentMedia([string]$Path) {
    Assert-EnrollmentPath $Path
    $names=@('AgentVMware.Bridge.exe','config.example.json','programs.example.json','README.md','install.ps1',
        'verify.ps1','interactive.ps1','watchdog.ps1','update.ps1','upgrade-policy.ps1')
    $items=@(Get-ChildItem -LiteralPath $Path -Force)
    if (Compare-Object ($names+'manifest.json') @($items.Name) -CaseSensitive) { throw 'Full interactive v3 media required.' }
    foreach ($item in $items) {
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid media entry.' }
    }
    $manifest=Get-Content -LiteralPath (Join-Path $Path 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.protocol -ne 3 -or $manifest.version -ne '1.1.0' -or $manifest.interactiveLauncher -isnot [bool] -or
        !$manifest.interactiveLauncher -or (Compare-Object $names @($manifest.files.name) -CaseSensitive)) { throw 'Unexpected media version or manifest.' }
    foreach ($entry in $manifest.files) {
        $sha=[Security.Cryptography.SHA256]::Create()
        $stream=[IO.File]::OpenRead((Join-Path $Path $entry.name))
        try { $digest=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','') }
        finally { $stream.Dispose(); $sha.Dispose() }
        if ($entry.sha256 -notmatch '^[a-f0-9]{64}$' -or $digest -ne $entry.sha256) { throw 'Media digest mismatch.' }
    }
}
function New-EnrollmentSettings([string]$Root,[string]$Pin) {
    if ($Pin -eq $ClientSha256) { throw 'Server and client pins must differ.' }
    $system=[Environment]::SystemDirectory
    $programs=@{}; $apps=@{}
    if ($EnableDiagnostics) {
        foreach ($name in 'hostname','whoami','ipconfig','tasklist','systeminfo') {
            $programs[$name]=@{path=Join-Path $system ($name+'.exe');args=@()}
        }
    }
    if ($EnableNotepad) {
        $apps.notepad=@{path=Join-Path $system 'notepad.exe';allowForeground=$true;allowDesktop=$true}
    }
    return [ordered]@{version=3;bindAddress=$GuestIPv4;allowedPeer=$HostIPv4;port=$Port
        serverSha256=$Pin;clientSha256=$ClientSha256.ToLowerInvariant()
        workspace=Join-Path $Root 'workspace';state=Join-Path $Root 'state';programs=$programs;apps=$apps}
}

# A persisted user CNG key lets Schannel find it after the enrolling process exits.
function New-EnrollmentCertificate($Store,[string]$Address) {
    $options=[Security.Cryptography.CngKeyCreationParameters]::new()
    $options.Provider=[Security.Cryptography.CngProvider]::MicrosoftSoftwareKeyStorageProvider
    $options.ExportPolicy=[Security.Cryptography.CngExportPolicies]::None
    $options.KeyUsage=[Security.Cryptography.CngKeyUsages]'Signing,Decryption'
    $options.Parameters.Add([Security.Cryptography.CngProperty]::new('Length',[BitConverter]::GetBytes([int]2048),0))
    $name='AgentVMwareV3-'+[guid]::NewGuid().ToString('N')
    $key=[Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::Rsa,$name,$options)
    $cert=$null; $rsa=$null; $added=$false
    try {
        $rsa=[Security.Cryptography.RSACng]::new($key)
        $req=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=AgentVMwareV3-'+$Address,$rsa,
            [Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
        $eku=[Security.Cryptography.OidCollection]::new()
        $null=$eku.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
        $req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($eku,$false))
        $req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
        $usage=[Security.Cryptography.X509Certificates.X509KeyUsageFlags]'DigitalSignature,KeyEncipherment'
        $req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new($usage,$true))
        $san=[Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
        $san.AddIpAddress([Net.IPAddress]::Parse($Address))
        $req.CertificateExtensions.Add($san.Build($false))
        $now=[DateTimeOffset]::UtcNow
        $cert=$req.CreateSelfSigned($now.AddMinutes(-5),$now.AddYears(1))
        $Store.Add($cert); $added=$true
        $pin=Get-EnrollmentPin $cert
        Confirm-EnrollmentCertificate $Store $pin
        return $pin
    } catch {
        if ($added) { $Store.Remove($cert) }
        $key.Delete()
        throw
    } finally {
        if ($cert) { $cert.Dispose() }
        if ($rsa) { $rsa.Dispose() }
        $key.Dispose()
    }
}
function Confirm-EnrollmentCertificate($Store,[string]$Pin,[switch]$Delete) {
    $found=@($Store.Certificates | Where-Object { (Get-EnrollmentPin $_) -eq $Pin })
    if ($found.Count -ne 1 -or !$found[0].HasPrivateKey) { throw 'The enrolled user certificate is missing or ambiguous.' }
    $rsa=[Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($found[0])
    try {
        if ($rsa -isnot [Security.Cryptography.RSACng] -or $rsa.Key.IsMachineKey -or $rsa.Key.IsEphemeral -or
            $rsa.Key.ExportPolicy -ne 0 -or $rsa.Key.KeyName -notmatch '^AgentVMwareV3-[a-f0-9]{32}$') { throw 'Unexpected key ownership or export policy.' }
        if ($Delete) { $Store.Remove($found[0]); $rsa.Key.Delete() }
    } finally { if ($rsa) { $rsa.Dispose() } }
}
function New-EnrollmentTask($Scheduler,[string]$Sid,[string]$Mode,[string]$Exe,[string]$Config) {
    $definition=$Scheduler.NewTask(0)
    $definition.Principal.UserId=$Sid
    $definition.Principal.LogonType=3
    $definition.Principal.RunLevel=0
    $definition.Settings.ExecutionTimeLimit='PT0S'
    $definition.Settings.MultipleInstances=2
    $definition.Settings.DisallowStartIfOnBatteries=$false
    $definition.Settings.StopIfGoingOnBatteries=$false
    $trigger=$definition.Triggers.Create(9)
    $trigger.UserId=$Sid
    $launch=$definition.Actions.Create(0)
    $launch.Path=$Exe
    $launch.Arguments=$Mode+' "'+$Config+'"'
    return $definition
}
function Test-EnrollmentTask($Task,[string]$Sid,[string]$Mode,[string]$Exe,[string]$Config,[string]$Account) {
    $def=$Task.Definition
    $owners=@($Sid,$Account)
    if ($def.Principal.UserId -notin $owners -or $def.Principal.RunLevel -ne 0 -or $def.Principal.LogonType -ne 3 -or
        $def.Triggers.Count -ne 1 -or $def.Triggers.Item(1).Type -ne 9 -or $def.Triggers.Item(1).UserId -notin $owners -or
        $def.Actions.Count -ne 1 -or $def.Actions.Item(1).Type -ne 0 -or $def.Actions.Item(1).Path -ne $Exe -or
        $def.Actions.Item(1).Arguments -cne ($Mode+' "'+$Config+'"')) { throw 'Refusing to operate on a changed logon task.' }
}
function Test-EnrollmentFirewall($Rule,[string]$Exe) {
    if ($Rule.ApplicationName -ne $Exe -or $Rule.Protocol -ne 6 -or $Rule.LocalPorts -ne [string]$Port -or
        $Rule.Direction -ne 1 -or $Rule.Action -ne 1 -or $Rule.EdgeTraversal -or !$Rule.Enabled -or
        $Rule.LocalAddresses -notin @($GuestIPv4,($GuestIPv4+'/32'),($GuestIPv4+'/255.255.255.255')) -or
        $Rule.RemoteAddresses -notin @($HostIPv4,($HostIPv4+'/32'),($HostIPv4+'/255.255.255.255'))) {
        throw 'Firewall scope mismatch. Review the exact rule locally.'
    }
}
function Set-EnrollmentFirewall([string]$Exe,[bool]$Add) {
    $name='AgentVMware-v3 '+$GuestIPv4+':'+$Port+' from '+$HostIPv4
    $policy=New-Object -ComObject HNetCfg.FwPolicy2
    $rules=$policy.Rules
    $existing=@($rules | Where-Object { $_.Name -eq $name })
    if (!$Add) {
        if ($existing.Count -ne 1) { throw 'Expected one matching firewall rule.' }
        Test-EnrollmentFirewall $existing[0] $Exe
        $rules.Remove($name)
        if (@($rules | Where-Object { $_.Name -eq $name }).Count) { throw 'Rule removal not verified.' }
        return
    }
    if ($existing.Count) { throw 'An existing firewall rule was preserved.' }
    $rule=New-Object -ComObject HNetCfg.FWRule
    $rule.Name=$name; $rule.ApplicationName=$Exe; $rule.Protocol=6
    $rule.LocalPorts=[string]$Port; $rule.LocalAddresses=$GuestIPv4; $rule.RemoteAddresses=$HostIPv4
    $rule.Direction=1; $rule.Action=1; $rule.EdgeTraversal=$false; $rule.Enabled=$true
    Test-EnrollmentFirewall $rule $Exe
    $rules.Add($rule)
    try { Test-EnrollmentFirewall ($rules.Item($name)) $Exe }
    catch { $rules.Remove($name); throw }
}

$firewall=$Action -in 'AllowFirewall','RemoveFirewall'
$new=$Action -in 'Plan','Install'
if ($new -or $firewall) {
    Test-EnrollmentAddress $GuestIPv4
    Test-EnrollmentAddress $HostIPv4
    if ($GuestIPv4 -eq $HostIPv4) { throw 'Host and guest addresses must differ.' }
}
if ($new) {
    if ($ClientSha256 -notmatch '^[a-f0-9]{64}\z') { throw 'Provide the client leaf DER SHA-256.' }
    Test-EnrollmentMedia $Media
} elseif (!$firewall -and $ServerSha256 -notmatch '^[a-f0-9]{64}\z') { throw 'Provide the enrolled server DER SHA-256.' }
if ($firewall) {
    if ($BridgePath -notmatch '\\Agent_VMware_v3\\1\.1\.0\\AgentVMware\.Bridge\.exe$') { throw 'Expected the enrolled bridge executable.' }
    Assert-EnrollmentPath $BridgePath
    if (!(Test-Path -LiteralPath $BridgePath -PathType Leaf)) { throw 'Missing enrolled executable.' }
} else {
    $root=Join-Path $env:LOCALAPPDATA 'Agent_VMware_v3'
    $dest=Join-Path $root '1.1.0'
    $config=Join-Path $root 'bridge.json'
    $exe=Join-Path $dest 'AgentVMware.Bridge.exe'
}
if ($Action -eq 'Plan') {
    [pscustomobject]@{ClientSha256=$ClientSha256;Config=$config;BridgePath=$exe;Workspace=Join-Path $root 'workspace'}
    return
}
$scope=if ($firewall) { "$BridgePath TCP $GuestIPv4 port $Port from $HostIPv4" } else { $root }
if (!$PSCmdlet.ShouldProcess($scope,$Action)) { return }
if (![Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop' -or
    [Environment]::OSVersion.Version -lt [version]'6.1.7601') { throw 'Requires x64 Windows PowerShell 5.1 on Windows 7 SP1 or later.' }
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$principal=[Security.Principal.WindowsPrincipal]::new($identity)
$admin=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($firewall) {
    if (!$admin -or $identity.IsSystem) { throw 'Use a separate elevated administrator session for firewall changes.' }
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($BridgePath)).DriveType -ne 'Fixed') { throw 'Expected local fixed storage.' }
    Set-EnrollmentFirewall $BridgePath ($Action -eq 'AllowFirewall')
    return
}
if ($admin -or $identity.IsSystem -or !$identity.User -or !$identity.IsAuthenticated -or ![Environment]::UserInteractive) {
    throw 'Use the signed-in standard user without elevation.'
}
$sid=$identity.User.Value
if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($root)).DriveType -ne 'Fixed') { throw 'Expected local fixed storage.' }
if ($new) {
    Assert-EnrollmentPath $env:LOCALAPPDATA
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($Media)).DriveType -eq 'Network') { throw 'Copy verified media to the guest first.' }
    if (Test-Path -LiteralPath $root) { throw 'Existing enrollment directory preserved.' }
    $null=& (Join-Path $Media 'install.ps1') -Preflight
} else {
    Assert-EnrollmentPath $config
    $settings=Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($settings.version -ne 3 -or $settings.serverSha256 -ne $ServerSha256 -or
        $settings.workspace -ne (Join-Path $root 'workspace') -or $settings.state -ne (Join-Path $root 'state')) {
        throw 'Enrollment identity or directory changed.'
    }
    if ($Action -eq 'Start') { Test-EnrollmentMedia $dest }
}
$scheduler=New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder=$scheduler.GetFolder('\')
$store=[Security.Cryptography.X509Certificates.X509Store]::new('My','CurrentUser')
$created=@()
$pin=$null
try {
    $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    if ($new) {
        $acl=[Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true,$false)
        foreach ($trusted in $sid,'S-1-5-18','S-1-5-32-544') {
            $who=[Security.Principal.SecurityIdentifier]::new($trusted)
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($who,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
        }
        $null=New-Item -ItemType Directory -Path $root
        Set-Acl -LiteralPath $root -AclObject $acl
        Assert-EnrollmentPath $root
        $pin=New-EnrollmentCertificate $store $GuestIPv4
        $settings=New-EnrollmentSettings $root $pin
        foreach ($dir in $settings.workspace,$settings.state) { $null=New-Item -ItemType Directory -Path $dir }
        $bytes=[Text.UTF8Encoding]::new($false).GetBytes(($settings | ConvertTo-Json -Depth 8))
        $stream=[IO.File]::Open($config,'CreateNew','Write','None')
        try { $stream.Write($bytes,0,$bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        $null=New-Item -ItemType Directory -Path $dest
        foreach ($item in (Get-ChildItem -LiteralPath $Media -Force)) { [IO.File]::Copy($item.FullName,(Join-Path $dest $item.Name),$false) }
        Test-EnrollmentMedia $dest
        $info=[Diagnostics.ProcessStartInfo]::new($exe,('check "'+$config+'"'))
        $info.UseShellExecute=$false; $info.CreateNoWindow=$true
        $info.RedirectStandardOutput=$true; $info.RedirectStandardError=$true
        $check=[Diagnostics.Process]::Start($info)
        try {
            if (!$check.WaitForExit(15000)) {
                $check.Kill()
                if (!$check.WaitForExit(3000)) { throw 'Check process exit unverified.' }
                throw 'Bridge check timed out.'
            }
            if ($check.ExitCode -ne 0) { throw 'Bridge account, ACL, address, port or certificate check failed.' }
        } finally { $check.Dispose() }
    } else { $pin=$ServerSha256.ToLowerInvariant(); Confirm-EnrollmentCertificate $store $pin }

    $tasks=foreach ($mode in 'serve','gui') {
        $name='AgentVMwareV3-'+$pin.Substring(0,16)+'-'+$mode
        if ($new) {
            $def=New-EnrollmentTask $scheduler $sid $mode $exe $config
            $task=$folder.RegisterTaskDefinition($name,$def,2,$sid,$null,3,$null)
            $created+=$name
        } else { $task=$folder.GetTask($name) }
        Test-EnrollmentTask $task $sid $mode $exe $config $identity.Name
        $task
    }
    if ($Action -eq 'Start') {
        foreach ($task in $tasks) {
            if ($task.State -eq 3) { $null=$task.Run($null) }
            elseif ($task.State -ne 4) { throw 'Task is neither running nor ready.' }
        }
    }
    if ($Action -eq 'Uninstall') {
        foreach ($task in $tasks) {
            if ($task.State -eq 4) { $task.Stop(0) }
            $timer=[Diagnostics.Stopwatch]::StartNew()
            while ($folder.GetTask($task.Name).State -ne 3) {
                if ($timer.ElapsedMilliseconds -gt 8000) { throw 'Task stop not verified.' }
                Start-Sleep -Milliseconds 150
            }
        }
        foreach ($task in $tasks) { $folder.DeleteTask($task.Name,0) }
        Confirm-EnrollmentCertificate $store $pin -Delete
    }
    [pscustomobject]@{ServerSha256=$pin;Config=$config;BridgePath=$exe;Workspace=$settings.workspace}
} catch {
    if ($new) {
        foreach ($name in $created) { $folder.DeleteTask($name,0) }
        if ($pin) { Confirm-EnrollmentCertificate $store $pin -Delete }
    }
    throw
} finally { $store.Close() }
