@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "AVM_MEDIA=%~dp0..\windows-guest"
set "AVM_OPTION=%~1"
set "AVM_PIN=%~2"
set "AVM_A=%~3"
set "AVM_B=%~4"
set "AVM_C=%~5"
set "AVM_EXTRA=%~6"
set "AVM_PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if exist "%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe" set "AVM_PS=%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%AVM_PS%" (
  echo [platform] Windows PowerShell 5.1 x64 is required. 1>&2
  exit /b 1
)
"%AVM_PS%" -NoLogo -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference='Stop'; $env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules');" ^
  "$stage='arguments'; $locks=[Collections.Generic.List[IO.FileStream]]::new(); try {" ^
  "$flags=@($env:AVM_A,$env:AVM_B,$env:AVM_C | Where-Object { $_ });" ^
  "if($env:AVM_OPTION -ne '-ManifestSha256' -or !$env:AVM_PIN -or $env:AVM_PIN -notmatch '\A[0-9a-f]{64}\z' -or $env:AVM_EXTRA -or" ^
  "($flags | Where-Object {$_ -notin '-Plan','-Apply','-Rollback','-StartInteractive'}) -or" ^
  "@($flags | Select-Object -Unique).Count -ne $flags.Count -or" ^
  "($flags -contains '-Apply' -and ($flags -contains '-Plan' -or $flags -contains '-Rollback')) -or" ^
  "($flags -contains '-Rollback' -and $flags -contains '-StartInteractive')) {" ^
  "throw 'Usage: windows-update.cmd -ManifestSha256 HEX64 [-Plan | -Apply] [-StartInteractive] or -Rollback [-Plan]' };" ^
  "$rollback=$flags -contains '-Rollback'; $interactive=$flags -contains '-StartInteractive';" ^
  "$plan=($flags -contains '-Plan') -or (!$rollback -and $flags -notcontains '-Apply');" ^
  "$stage='policy'; if($PSVersionTable.PSVersion -lt [version]'5.1' -or ![Environment]::Is64BitProcess){throw 'Requires PowerShell 5.1 x64'};" ^
  "$policies=@(Get-ExecutionPolicy -List); if($policies.Count -ne 5){throw 'Cannot verify all policy scopes'};" ^
  "$explicit=@($policies | Where-Object { $_.ExecutionPolicy -ne 'Undefined' });" ^
  "foreach($p in $explicit){ if($p.ExecutionPolicy -notin 'RemoteSigned','Unrestricted'){throw ('Refusing explicit '+$p.Scope+' policy '+$p.ExecutionPolicy)} };" ^
  "if(!$explicit.Count){Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned -Force};" ^
  "$effective=Get-ExecutionPolicy; if($effective -notin 'RemoteSigned','Unrestricted'){throw ('Unsupported effective policy '+$effective)};" ^
  "Write-Output ('[policy] '+$effective+'; no persistent policy changes.');" ^
  "$stage='manifest'; $dir=[IO.Path]::GetFullPath($env:AVM_MEDIA);" ^
  "if(![IO.Directory]::Exists($dir) -or ([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]::ReparsePoint)){throw 'Require an extracted windows-guest directory next to scripts'};" ^
  "function Test-LockedDigest([string]$Name,[string]$Pin){" ^
  "$file=[IO.Path]::Combine($dir,$Name); if([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint){throw ('Redirected file '+$Name)};" ^
  "$stream=[IO.File]::Open($file,'Open','Read','Read'); $locks.Add($stream);" ^
  "$hash=[Security.Cryptography.SHA256]::Create(); try{$actual=[BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','')}finally{$hash.Dispose()};" ^
  "if($actual -ne $Pin){throw ('SHA-256 mismatch for '+$Name)} };" ^
  "Test-LockedDigest 'manifest.json' $env:AVM_PIN;" ^
  "$manifest=[IO.File]::ReadAllText([IO.Path]::Combine($dir,'manifest.json')) | ConvertFrom-Json;" ^
  "$stage='media'; $names=@('AgentVMware.Bridge.exe','config.example.json','programs.example.json','install.ps1','watchdog.ps1','verify.ps1','README.md','interactive.ps1','update.ps1','upgrade-policy.ps1');" ^
  "if($manifest.version -ne '1.1.0' -or $manifest.protocol -ne 3 -or $manifest.interactiveLauncher -ne $true -or" ^
  "$manifest.files.Count -ne $names.Count -or [IO.Directory]::GetFileSystemEntries($dir).Length -ne $names.Count+1){throw 'Expected full Windows 1.1.0 media'};" ^
  "foreach($name in $names){$entry=@($manifest.files | Where-Object {$_.name -ceq $name});" ^
  "if($entry.Count -ne 1){throw ('Missing or duplicate media entry '+$name)}; Test-LockedDigest $name $entry[0].sha256};" ^
  "Write-Output '[media] Verified guest manifest and all payload files.';" ^
  "$update=[IO.Path]::Combine($dir,'update.ps1'); $options=@{ExistingWin10=$true;Rollback=$rollback;StartInteractive=$interactive};" ^
  "$stage='plan'; & $update @options -Plan;" ^
  "if(!$plan){ $stage='confirmation'; $word=if($rollback){'ROLLBACK'}else{'APPLY'};" ^
  "Write-Output ('Existing Windows 10 Bridge. Restart two user tasks. StartInteractive='+$interactive+'. Type '+$word+' to continue:');" ^
  "if([Console]::ReadLine() -cne $word){throw 'Cancelled before switching versions'};" ^
  "$stage=$word; & $update @options; Write-Output ('['+$word+'] Completed. Verify the pinned host connection and workspace round-trip.') }" ^
  "}catch{[Console]::Error.WriteLine(('['+$stage+'] '+$_.Exception.Message)); exit 1}finally{foreach($stream in $locks){$stream.Dispose()}}"
exit /b %errorlevel%
