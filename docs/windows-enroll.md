# 新 Windows 来宾的 Bridge v3 配对

适用于 Windows 7 SP1 x64 和 Windows 10 x64 的全新专用标准用户。来宾需具备 .NET Framework 4.8、64 位 Windows PowerShell 5.1 和已配置的受控专用网络。使用现有部署时请参阅[升级和验收说明](windows.md)。本向导不会覆盖已有目录、修改网卡或设置自动登录。

## 准备介质和指纹

1. 独立核对发布包来源和摘要。在来宾挂载可信只读介质，保留完整的 `windows-guest` 目录，向导位于同级的 `scripts\windows-enroll.ps1`。不要把向导放入受清单保护的来宾目录。若从源码构建，使用完整交互版本，省略 `-CoreOnly`。
2. 宿主保管该机专用的客户端证书和私钥。证书须允许 Client Authentication。向导只接收客户端叶证书 DER 的 64 位十六进制 SHA-256。若宿主已具备 Node 22，可在宿主对 PEM 证书运行以下只读命令。不要把客户端私钥复制到来宾。

```powershell
node -e "const c=require('node:crypto'),f=require('node:fs'),x=new c.X509Certificate(f.readFileSync(process.argv[1]));console.log(c.createHash('sha256').update(x.raw).digest('hex'))" 'D:\VMKeys\client.pem'
```

3. 核对 VMware 网络确实隔离，并确认宿主在该网络的源 IPv4 与来宾当前 IPv4。可在来宾运行 `scripts\windows-preflight.cmd` 只读查看环境。下面例子假设介质位于 `D:`，请使用实际地址和介质路径。

## 在来宾标准用户会话中安装

先预览介质和目标路径，再按提示确认安装。仅预览不会创建证书、任务或防火墙规则。

```powershell
$wizard = 'D:\scripts\windows-enroll.ps1'
$argsForGuest = @{
    Media = 'D:\windows-guest'
    GuestIPv4 = '192.168.56.20'
    HostIPv4 = '192.168.56.1'
    ClientSha256 = Read-Host '输入已独立核对的宿主客户端证书 SHA256'
    Port = 30443
}
& $wizard -Action Plan @argsForGuest | Format-List
$receipt = & $wizard -Action Install @argsForGuest
$receipt | Format-List
```

默认程序和应用清单为空。需要开放相应能力时，在执行 `Install` 的同一条命令上增加开关。

| 开关 | 授权内容 |
|---|---|
| `-EnableDiagnostics` | 允许无参数运行系统目录下的 hostname、whoami、ipconfig、tasklist、systeminfo |
| `-EnableNotepad` | 允许在登录桌面启动系统记事本，并操作由当前会话创建的记事本窗口 |

安装在 `%LOCALAPPDATA%\Agent_VMware_v3` 下创建程序、私有配置、工作区和状态目录。服务器证书有效期一年，具有 Server Authentication 用途，存放在该用户的 `CurrentUser\My`。私钥留在来宾本地不可导出的用户 CNG 密钥容器。向导不导出私钥，不修改信任根。保存回执中的 `ServerSha256` 和 `BridgePath`，分别用于宿主核对和管理员防火墙步骤。

安装会创建两个以 `AgentVMwareV3-<指纹前16位>-` 开头的登录任务，分别运行 `serve` 与 `gui`。两者只使用该标准用户的交互登录令牌，不保存密码，不提升权限。安装完成时只登记任务。若本机策略禁止标准用户登记任务，请保留故障信息，勿改用管理员运行整个安装。

## 独立的来宾管理员步骤

管理员从可信只读介质打开另一个提升的 PowerShell 会话。将示例路径换成普通用户回执中的完整 `BridgePath`。不要以管理员身份执行普通用户目录里的脚本或程序。

```powershell
$wizard = 'D:\scripts\windows-enroll.ps1'
$scope = @{
    BridgePath = 'C:\Users\vmuser\AppData\Local\Agent_VMware_v3\1.1.0\AgentVMware.Bridge.exe'
    GuestIPv4 = '192.168.56.20'
    HostIPv4 = '192.168.56.1'
    Port = 30443
}
& $wizard -Action AllowFirewall @scope
```

该步骤仅允许指定宿主 IPv4 访问指定来宾 IPv4、TCP 端口和程序。不会禁用防火墙，也不会覆盖同名规则。已有的其他规则仍然生效，请独立排查更宽的旧规则。

## 启动并核对

回到普通用户会话，重新登录或显式启动两个任务。

```powershell
& $wizard -Action Start -ServerSha256 $receipt.ServerSha256 | Format-List
```

若已重新登录，可使用之前保存的服务器指纹字符串代替变量。任务启动结果不能证明握手成功。宿主使用 `kind=bridge`，设置来宾地址、端口、`serverSha256` 及宿主本地的 `certFile`、`keyFile`。完成目标登记后执行 `pair --vm <vmId>`，再执行 `doctor --vm <vmId> --check-guest` 并复核工作区读写。需要 GUI 时应确认桌面已解锁并检查 `interactive`。见[Windows 来宾验收流程](windows.md)。

## 回滚

1. 停止宿主发起的新任务并核对已派发操作。管理员会话先执行 `& $wizard -Action RemoveFirewall @scope`，路径、地址和端口必须与原规则相同。
2. 普通用户执行 `& $wizard -Action Uninstall -ServerSha256 $receipt.ServerSha256`。向导检查证书、任务账户、触发器及固定动作，仅停止并删除本次配对任务及对应的证书与密钥。发现身份不符时停止操作。
3. 卸载保留配置、程序、工作区与回执。核对业务文件和操作记录后再由用户决定归档或移除该专用目录。安装中断时先检查任务计划程序和该用户的证书库。安装失败会尝试回退本次创建的任务与密钥，遗留文件不会被自动覆盖。

开发验证使用 `tests/windows-enroll.test.mjs` 的模拟介质、任务和防火墙对象，覆盖清单、参数、权限及规则范围。尚需在对应 Windows 版本的来宾内核验真实证书持久化、任务注册、登录启动和双向 TLS。
