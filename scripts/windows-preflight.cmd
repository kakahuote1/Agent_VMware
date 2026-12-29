@echo off
setlocal
title Agent VMware - read-only guest preflight
echo Guest prerequisites only. No changes or network requests.
echo.
ver
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $win=[Environment]::OSVersion.Version; 'Windows build       '+$win; '64-bit session      '+[Environment]::Is64BitProcess; 'PowerShell          '+$PSVersionTable.PSVersion; $r=[Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full','Release',0); '.NET 4.8 or later   '+($r -ge 528040); $p=New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent()); 'Elevated session    '+$p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); 'Active private IPv4'; foreach($n in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()){if($n.OperationalStatus -eq 'Up'){foreach($u in $n.GetIPProperties().UnicastAddresses){if($u.Address.IPAddressToString -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)'){ '  '+$u.Address.IPAddressToString }}}}"
if errorlevel 1 echo Could not read all prerequisites. Check PowerShell and .NET.
echo.
echo Required: Win7 SP1 x64 or later, PowerShell 5.1, .NET 4.8,
echo non-elevated user, managed private network.
pause
endlocal
