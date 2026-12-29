# Agent_VMware Windows Bridge 1.1.0 · 协议 v3

本包应在指定的 Windows 客户机内以专用普通账户运行。完整包支持手动启动交互代理，精简包只接受空的 `apps`。默认配置未授权任何程序或窗口。安装器和交互代理不提供提权、解锁、自动登录、证书导入、网络配置或防火墙修改。

## 平台与信任

- 使用 x64 Windows 10/11。兼容路径要求 Windows 7 SP1 x64（最低 6.1.7601）、已安装 .NET Framework 4.8（Release 至少 528040）及 64 位 Windows PowerShell 5.1。仅在已维护、受控隔离且具备 TLS 1.2 互通能力的环境使用旧系统。脚本不安装运行库。平台门槛通过后仍需在目标系统验证 Schannel、证书、交互应用及真实握手。
- 先通过可信渠道核对整个发行介质的 SHA-256，再解压到新目录。`.\install.ps1 -VerifyMedia` 检查包内清单，`.\install.ps1 -Preflight` 还检查平台及账户。清单本身不能认证发行者。
- 在专用本地 NTFS 目录分别放置程序、私有配置、工作区和状态。它们应彼此独立。禁止其他普通用户修改这些目录或受信任的 EXE。配置和状态仅允许专用账户、SYSTEM 及受信任的管理员读取。避免共享目录、同步盘、联接及重解析点。
- 把 `config.example.json` 复制到私有配置位置。指定已存在的唯一主机专用 IPv4、匹配的宿主地址和端口。客户机服务器证书须位于当前账户的 CurrentUser\My，含服务器身份验证用途及可访问的私钥。宿主使用独立的客户端身份验证证书。双方分别核对叶证书 DER 的 SHA-256 指纹。维护需要单独的 `adminSha256`。配置和发行包不含密钥。克隆或更换证书后重新核对身份。

## 首次部署或通用侧装

```powershell
.\install.ps1 -Preflight -Config C:\VMPrivate\bridge.json
.\install.ps1 -Config C:\VMPrivate\bridge.json -Destination C:\VMPrivate\1.1.0
Set-Location C:\VMPrivate\1.1.0
.\watchdog.ps1 -Config C:\VMPrivate\bridge.json
```

带配置的预检会读取证书和网卡并要求监听端口空闲。安装器会在父目录内新建临时目录，复制并逐项复核介质后检查新配置，通过才移动到新目录。不会覆盖已有版本。使用 `-UpdateFrom C:\VMPrivate\1.0.1` 可在旧 v3 仍监听时先完成侧装，端口检查推迟到启动。若预检失败，按错误中列出的临时路径核查本次文件。

需要一步启动时给安装命令加 `-Start`，旧服务必须已正常停止。若用户也明确批准桌面操作，可再加 `-StartInteractive`，交互代理随本次控制台监督结束。也可在同一已解锁账户的另一控制台单独运行 `.\interactive.ps1 -Config C:\VMPrivate\bridge.json`。请先完成作业再停止这些进程。通用安装不会新建登录任务。维护期间暂时拒绝业务请求，监督脚本不会在此期间自动重启。

## 已登记的 Windows 10 登录任务升级

以下流程仅适用于 `C:\ProgramData\Agent_VMware_v3\private` 下已有 `1.0.1`、`bridge.json`、`workspace`、`state` 和当前普通账户的两个登录任务 `AgentVMwareV3-Bridge`、`AgentVMwareV3-Desktop`。升级会短暂停止这两个任务并使旧会话失效。先结束作业并暂停宿主请求。在客户机内核对 `workspace\upgrade110.zip` 的宿主提供摘要，然后执行以下命令。示例假定 ZIP 的根目录是完整介质。

```powershell
Set-Location C:\ProgramData\Agent_VMware_v3\private\workspace
Expand-Archive -LiteralPath .\upgrade110.zip -DestinationPath .\upgrade110
Set-Location .\upgrade110
.\update.ps1 -ExistingWin10 -StartInteractive -Plan
.\update.ps1 -ExistingWin10 -StartInteractive
```

`-Plan` 只检查安装环境、原目录、配置结构及两个任务的启动参数。正式执行先侧装到 `1.1.0` 并创建 `bridge-1.1.0.json`。原有程序继续保留，另加 `whoami`、`ipconfig`、`tasklist` 和 `systeminfo` 的固定只读参数组合。若别名冲突则停止。`-StartInteractive` 只为原本已允许前台启动的系统记事本启用 `allowDesktop` 并启动交互任务。不提供此参数时保留原桌面配置。

只接受单个普通权限的交互登录操作，入口为旧版 EXE 的 `serve` 或 `gui`，或指定的 Windows PowerShell 启动脚本。释放旧端口后再次完整检查。脚本把旧版目录、原配置及任务 XML 保存在 `rollback-1.1.0`，新版沿用 `1.0.1\AgentVMware.Bridge.exe` 和 `bridge.json` 的固定路径，与 `AgentVMwareV3-HostOnly` 防火墙规则匹配。版本以介质清单为准。两个任务定义、防火墙规则、触发器、账户及登录方式均保持原样。

若切换或启动失败，脚本尝试恢复文件与原任务运行状态。若启动器不匹配、权限不足或备份目录已存在，先核对任务和私有配置。可将新包装到独立目录进行通用预检，须由原任务所有者核对实际启动器及防火墙程序路径后再安排切换。不要强行终止未知进程、提高权限或覆盖备份。若发生断电等中断，请逐一核对活动目录、侧装目录与备份清单，避免重复执行。

宿主验收失败时，从同一份已核验介质运行 `.\update.ps1 -ExistingWin10 -Rollback`，恢复原程序和原 `bridge.json`，并把新版保留在 `1.1.0` 和 `bridge-1.1.0.json`。若任务已被另行修改，先比对备份，勿盲目导入 XML。

## 验收

从已登记的宿主重新建立双向 TLS 连接，核对协议版本、服务实例和能力，执行 `file.stat` 读取 `workspace:/`。在客户机新目录内 60 秒内执行 `.\verify.ps1 -Config <当前配置> -InstanceId <本次实例>` 并核对宿主应答。端口监听、任务存在和平台预检均不能证明业务就绪。再使用独立测试文件验证读写摘要，并按授权范围测试命令与窗口。清理时仅处理本轮已核实的临时文件。

## 受信任的程序与后台作业

`programs.example.json` 列出可选择的诊断命令。逐一审核后仅复制所需项。每个条目指向工作区及状态目录外的可信绝对 EXE 路径。`args` 指定唯一参数数组，省略代表空数组。可用互斥的 `argumentSets` 指定 1 到 32 个完整参数数组，按字符串逐项精确比较。不接受通配、任意追加参数或动态脚本。避免允许从工作区加载插件、模块或任意命令的程序。

`command` 与 `job.start` 共用两进程上限。`job.start` 只确认进程已启动，返回 `jobId`。用同一会话的 `job.status` 或 `job.cancel` 指定 `targetOperationId`。默认运行上限 60 秒，可设置 1 到 1800 秒。标准输出和错误输出各保留最多 65536 字节前缀，可用 `maxBytes` 降低限额。成功、非零退出、取消、超时、未知分别对应 `succeeded`、`failed`、`cancelled`、`timed_out`、`unknown`。取消只针对直接启动的根进程，无法证明派生进程或外部副作用已停止。输出仅保存在内存中，最多 32 条状态，结束 15 分钟后失效。后台进程仍可能在断线后运行到截止时间。断开会话或重启服务后不能接管旧作业。

## 受限窗口自动化

```json
{
  "apps": {
    "notepad": {
      "path": "C:\\Windows\\System32\\notepad.exe",
      "args": [],
      "allowForeground": true,
      "allowDesktop": true
    }
  }
}
```

应用别名只用 1–80 个 ASCII 字母、数字、下划线或连字符。客户端只能请求别名，启动参数由本机固定。旧 v3 配置省略 `allowDesktop` 时保持原有启动与正常关闭权限。更改配置后重启两端并重新连接。仅在相同清单、已授权且心跳有效的交互代理存在时声明相应能力。启动应用可能改变客户机焦点。

1. `gui.launch` 返回 `launchId`。只允许本次会话新启动、进程身份和窗口句柄仍可核验、当前处于前台的主窗口。拒绝锁屏、断开的登录桌面、其他窗口及已退出的启动器。服务或交互代理重启后需重新启动应用。
2. `desktop.observe` 返回客户区尺寸、`revision` 和最多 192 个 UI Automation 节点，深度上限 24。`bounds` 是相对于客户区左上角的像素坐标。密码节点不返回名称和值。树截断时禁止截图与动作。`desktop.capture` 只请求该窗口绘制客户区，返回 PNG、尺寸和相应版本。每边不超过 4096 像素，总像素不超过 4096 × 2160，PNG 不超过 512 KiB。检测到密码控件时拒绝截图。窗口仍可能展示其他敏感信息，须限制授权应用及文档。
3. `desktop.act` 必须带最新 `revision`。点击可指定 `nodeId` 或 `x,y`。文本替换使用指定的可写控件或唯一焦点控件，支持 UIA ValuePattern 和经典 Edit。Windows 的 `text:""` 清空控件内容。经典 Edit 的版本包含选区起止位置，选区为空时记录光标位置。按键仅接受预设导航和编辑键。拖动使用 `x,y,toX,toY`，滚动使用 `x,y,delta`。不使用全局输入、系统剪贴板或整屏截图。部分渲染应用和自绘控件可能不支持指定消息或窗口绘制。
4. 文本以回读比对结果为准，其他动作的 `verified` 表示观察到控件树状态变化。核对后续观察以确认业务目标。`STALE_REVISION` 需重新观察。`EFFECT_UNVERIFIED` 表示可能已产生效果，先查回执并确认窗口状态。若 UIA 或截图阻塞超时，交互代理会退出，需要重新启动并建立新的窗口所有权。
