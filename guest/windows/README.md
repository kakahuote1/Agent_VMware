# Agent_VMware Windows Bridge 1.0.1 (protocol v3)

Windows 10/11 x64, .NET Framework 4.8, Windows PowerShell 5.1 or PowerShell 7. No network, firewall, account, service registration or scheduled task changes. Operate under one dedicated non-administrative Windows account in the intended guest. Run the interactive companion only when the user has expressly authorized guest desktop operation.

1. Verify the release digest against the trusted distribution. From an unmodified directory run `./install.ps1 -VerifyMedia`. The manifest checks integrity. It does not authenticate its author.
2. Outside the package, create separate empty local NTFS directories for the workspace and private state. Restrict private state, binaries and the configuration to the dedicated user and trusted administrators. Do not host them inside the workspace. Do not permit untrusted local users to modify them or the configured program files.
3. Copy `config.example.json` to a private location outside those two directories. Supply one exact private guest IPv4 on an existing host-only interface and the matching private host IP. Use a unique server certificate with Server Authentication EKU, an accessible private key in the guest's CurrentUser My store, and a different dedicated Client Authentication EKU certificate at the host. Set lower-case SHA-256 fingerprints over DER leaf certificates. No PEM or private key belongs in the config. Include a distinct optional `adminSha256` for maintenance. Only the matching client can request maintenance.
4. Run `./install.ps1 -Config C:\VMPrivate\bridge.json -Destination C:\VMPrivate\bridge-v3`. It stages an entirely new directory after read-only checks. No listener starts automatically. Existing packages are never replaced.
5. From that new directory run `./watchdog.ps1 -Config C:\VMPrivate\bridge.json` in a dedicated console, or run `./AgentVMware.Bridge.exe serve C:\VMPrivate\bridge.json` for one service instance. A listening socket alone is insufficient to declare the guest ready. Connect from a registered host, check version and instance, then use `file.stat` on `workspace:/`. Verify on the guest within 60 seconds with `./verify.ps1 -Config C:\VMPrivate\bridge.json -InstanceId <instance>` and check host receipt. Stop the new process and restore the previous private configuration and package if validation fails.
6. Only when authorized, use the optional launcher `./interactive.ps1 -Config C:\VMPrivate\bridge.json` from an unlocked interactive session under the same dedicated identity. The service and the companion must use exactly the same private state. Launching an application may change focus inside the guest. No screenshot, forced close, unlock or host input is supported.
7. For shutdown, wait for operations to finish and stop the dedicated console responders. Maintenance temporarily rejects new operations while authenticated health remains available. The manual supervisor will not restart a failed process within that interval. No reboot persistence is installed.

Commands are disabled by default. Each entry in `programs` must specify a trusted absolute EXE path outside the workspace and one exact argument array. Example entry for a local offline report generator:

```json
{
  "programs": {
    "summary": {"path": "C:\\TrustedApps\\Report.exe", "args": ["--summary"]}
  },
  "apps": {
    "viewer": {"path": "C:\\TrustedApps\\Viewer.exe", "args": ["--readonly"], "allowForeground": true}
  }
}
```

For GUI applications use a 1–80 character alias consisting of ASCII letters, digits, underscores or hyphens. The guest uses the exact configured argument array when launching the application. Omitting `args` supplies no arguments. The client supplies only the alias. No command shell is used. Both the listener and the interactive companion must load the same `apps` configuration. Restart both after changing it, then reconnect and check `interactive` before requesting an application launch. Existing windows cannot be reclaimed after restart.

Never authorize program entries that load untrusted modules, scripts, commands or plugins from the workspace. Use a fresh identity per guest, validate pins independently and rotate them manually when cloning, renewing or losing keys. Protect private state and the account as you would a local application login. Review disk usage for receipts and interrupted transfers. The local state must never be included in a release.
