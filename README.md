# Agent_VMware 1.1.0

一个 Windows stdio MCP 入口管理多台本地 VMware Workstation 虚拟机。主机管理使用 vmrun，可选本机 vmcli 与 VIX 或只读 REST 探针。Linux 接入使用系统 OpenSSH 与 SFTP，Windows 使用包内 Bridge v3。每个客户端有独立进程，同一用户的进程共用本机登记和 SQLite 状态库。所有机器共用四个工具入口。

1.1.0 增加专用实验机管理、固定 Alpine 模板部署、后台命令和指定应用窗口的观测与操作。管理目录、来宾登录和交互能力分别授权。只需要访问已有机器时，可按下文登记，不必启用实验机管理。

## 第一次使用

1. 校验发行目录外的 SHA256SUMS.txt。将 win-x64 ZIP 解压到全新的本地目录，例如 `D:\Apps\Agent_VMware`。不要覆盖正在使用的旧版或把状态目录放进安装包。二进制包包含 Node 运行时和 Windows 客户机组件，宿主机仍需已安装的 VMware Workstation。Linux 还要求 Windows OpenSSH 客户端。
2. 在解压目录的 PowerShell 终端执行下列命令。`verify.cmd` 校验文件并用临时状态库验证 MCP 握手。`init` 记录本地 vmrun 位置，`inventory` 读取本机清单，不启动或登录虚拟机。

```powershell
.\verify.cmd
.\agent-vmware.cmd init
.\agent-vmware.cmd inventory
.\agent-vmware.cmd doctor
```

若 vmrun 未在常见安装路径，给 init 增加 `--vmrun "D:\VMware\vmrun.exe"`。要区分运行和暂停、确认关机，请在 init 时指定 Workstation 自带的 `--vmcli "D:\VMware\vmcli.exe"`。已有登记可再次运行 `init --vmcli "D:\VMware\vmcli.exe"`，使用 `--vmcli off` 关闭。工具用同目录的 VMware VIX 组件确认暂停状态，详见 [电源证据](docs/workstation.md)。命令 `help` 可查看所有本机管理操作。建议为工作区、客户端状态与每台机器分别保留专用目录。不要使用主机共享目录、同步盘或可由客户机改写的目录。

3. 只需要电源与状态管理时，沿用清单里的实际 VMX 路径，跳过下面的 profile 命令及 enroll 的 `--profile linux01`。接入 Linux 时复制 `examples/linux.json` 到独立配置目录，修改 SSH 别名、已存在的 Linux 工作区和主机工作区。主机密钥应事先通过独立渠道核对。该账户必须已经有访问所需目录的权限。下面路径和名称均为示例。

```powershell
.\agent-vmware.cmd profile --id linux01 --file "D:\VMConfig\linux.json"
.\agent-vmware.cmd enroll --vmx "D:\Lab\Ubuntu\Ubuntu.vmx" --alias Ubuntu --id ubuntu --client codex --profile linux01
.\agent-vmware.cmd doctor --client codex --vm ubuntu
```

4. 初次登记仅授予该客户端 `inspect`。若来宾已经运行，执行本机配对，核对机器身份后在独立终端授权。后续可把同一配置给其他客户端但必须各自授权。新增第二台 Linux 只需登记另一台机器、不同的 SSH 别名和配置，无须更换 MCP。`grant` 会替换整组权限。省略 `command` 即可禁止执行来宾命令。

```powershell
.\agent-vmware.cmd pair --vm ubuntu
.\agent-vmware.cmd grant --client codex --vm ubuntu --rights inspect,connect,read,write
.\agent-vmware.cmd doctor --client codex --vm ubuntu --check-guest
```

5. 参照 [Codex 配置](examples/mcp.toml) 或 [JSON 配置](examples/mcp.json) 为每个客户端只增加一个 stdio 服务，调整绝对路径、客户端名称与超时。先保留旧工具只读对比。当前脚本不会代写客户端配置、自动改网络或激活 Windows 服务。示例里的 `--client` 是本机策略选择器，无法隔离同一操作系统账户下可直接改写配置的程序。

Windows 使用 [Windows 说明](docs/windows.md) 和 `examples/windows.json`。客户机中的 v3 程序在便携包的 `windows-guest`，由受限普通账户启动。先核验双向证书与目录权限。旧 HTTP Bridge 只能检查指定端点的连通性。没有默认网段搜索、共享认证头或隐式登录。

### 从挂起恢复 Windows

已配对的 Bridge v3 使用证书连接。要使用 1.1.0 新增的后台任务和窗口操作，需一并更新 Windows 客户机组件并检查握手返回的 `capabilities`。保留原证书、指纹和 Windows 登录策略。首次开机或注销后须先正常登录，桌面控制还要求用户解锁。

1. 读取 `inspect.status` 并核对机器与代次。仅在明确允许恢复且状态为 `suspended` 时调用一次 `power.start`，指定 `resume:true`。该参数禁止在已关机或挂起证据缺失时冷启动。
2. 确认返回 `powerVerified:true` 和 `running`，使用最新代次执行 `connect`，指定 `channel:"bridge"`、`autoStart:false` 和 `waitForReady:true`。可用 `timeoutMs:60000` 为网络和时钟恢复留出时间。就绪回执见 `readiness`。
3. 用新会话执行 `file.stat` 读取 `workspace:/`，退出前 `disconnect`。桌面能力单独看 `interactive`。遇到 `POWER_UNVERIFIED` 先核查状态，旧会话过期时重新连接。
4. 外层客户端可用 `scripts/mcp-result.mjs` 的 `mcpResult(reply)` 解析结构化结果和旧版文本响应。外层拒绝、取消和无效回复均按失败处理。保留审核原因，停止自动操作，核对实际状态和操作记录。禁止根据无法解析的回执重放电源命令。

## 创建和管理实验机

有两条创建路径。需要空白机器或自备安装介质时选 `vm.create`。需要自动部署并通过 SSH 连接时，`vm.install` 只接受固定模板 `alpine-virt-3.23.4`，支持 x86_64。它不提供通用 ISO 无人值守安装，也不把完整操作系统安装到硬盘。

首次使用可直接从本机终端执行 `.\agent-vmware.cmd provision --root "E:\VM-Lab" --id lab01 --client codex`。目录需已存在。确认管理范围和本次安装后，工具会下载、校验、建机、启动、核对 SSH 身份和工作区并登记。也可先按下一节设置三端共用的长期授权。

Windows 来宾首次部署可参考[普通用户配对向导](docs/windows-enroll.md)。在来宾中双击 `scripts\windows-preflight.cmd` 可先检查系统、会话和专用 IPv4。

### 启用专用目录

先准备一个仅可信本机用户可写的独立目录，配置匹配的 VMware Workstation 工具。下例会设置管理目录和长期获准的客户端列表，请先核对现有配置。

```powershell
.\agent-vmware.cmd fleet-init --root "D:\VM-Lab" --clients codex
```

列表内的每个客户端均会获得新建及克隆机器的 `inspect,power,snapshot,manage` 权限。自动部署的机器另授予 `connect,read,write,command,jobs`。已有目标还需单独授予该机的 `inspect,manage`。创建、克隆和更改机器配置均需逐次审批。

| 目标 | 可以请求的操作 |
|---|---|
| `_fleet` | `inspect` 的 `kind:"fleet"` 查询可用模板和管理代次。用 `run` 的 `iso.fetch` 缓存并校验固定镜像，`vm.create` 创建空白机器，`vm.install` 自动部署并启动 Alpine |
| 已登记的专用目录机器 | 以源机 ID 执行 `vm.clone` 完整克隆。用 `vm.configure` 调整 CPU 和内存，`vm.expand` 扩大虚拟盘，`vm.network` 配置网卡，`iso.mount` 和 `iso.eject` 管理光驱 |

对已有机器的这些管理操作要求核实关机和磁盘状态。完整克隆不会沿用源机的配对配置。扩盘不自动扩分区。光驱和网络设置仅回读虚拟硬件配置。详细条件见[实验机管理](docs/fleet.md)。

### 自动部署 Alpine

部署需要 Workstation 的磁盘管理和制镜工具、Windows OpenSSH、可用的 Host-only VMnet1 网络、至少 2 GiB 可用磁盘和 640 MiB 可用内存。首次使用需能取得指定镜像，缓存命中时仍核对长度和 SHA-256。以下两种入口任选其一，使用唯一的新机器 ID。

- 在本机交互终端执行 `.\agent-vmware.cmd provision --id lab01 --client codex`，核对部署预览并按提示确认。
- 使用 MCP 时，先以 `inspect` 查询管理代次，再用 `run` 提交部署请求。下面分别是两次调用的参数。把示例中的代次换成查询结果，按文末审批流程确认第二次调用。

```json
[
  {"kind":"fleet","vmId":"_fleet"},
  {"action":"vm.install","vmId":"_fleet","generation":1,"requestId":"install-lab01","newId":"lab01","template":"alpine-virt-3.23.4","timeoutMs":600000}
]
```

模板使用 1 个 vCPU、512 MiB 内存和 1 GiB 数据盘。系统以 **diskless** 模式从启动镜像和配置盘引导，`workspace:/` 指向数据盘上的 `/srv/avm/home/work`。请保留两张光盘和数据盘。系统运行时的其他修改可能随重启丢失。数据盘单独不能引导该模板，完整克隆会移除光盘。

部署会开机，通过串口核对本次安装标识、来宾地址和 SSH 主机公钥，并以普通用户 `avm` 检查 SSH 和工作区。成功后核对 `registered`、`paired` 和 `workspaceVerified`，再对新机器查询 `status` 和执行 `connect`。模板不预装图形桌面。若部署中断，先按原请求的 `_fleet` 和 `operationId` 查记录，核对实际开机状态、专用目录与串口日志，避免重复创建。

## 如何调用

| 工具 | 用法 |
|---|---|
| `Agent_VMware_find` | 查询 machines、profiles、capabilities、operations。传 op 可取严格的动作参数表 |
| `Agent_VMware_inspect` | doctor、status、hardware、tools、connection、variable、snapshot.tree、snapshot.health、operation、transfer、guest.operation、files、file.stat、file.read、gui、job.status、fleet |
| `Agent_VMware_run` | `connect`、`disconnect`、`power.*`、`snapshot.*`、`command`、`file.write`、`file.upload`、`file.download`、`gui.launch`、`gui.close`、`desktop.*`、`job.start`、`job.cancel`、`bridge.maintenance`、`vm.*`、`iso.*` |
| `Agent_VMware_workflow` | plan、execute、resume、cancel。限定单台机器、最多 32 步，危险操作须单独调用 |

下面四个对象依次是 find、inspect、run 和 inspect 的参数。将 generation 和 sessionId 替换为上一步实际返回值。

```json
[
  {"kind":"machines","query":"Ubuntu","includeOffline":true},
  {"kind":"status","vmId":"ubuntu","refresh":true},
  {"action":"connect","vmId":"ubuntu","generation":1,"requestId":"c1","channel":"ssh","autoStart":false},
  {"kind":"files","vmId":"ubuntu","generation":1,"sessionId":"SESSION","path":"workspace:/","limit":20}
]
```

`workspace:/` 对应来宾配置根。`hostPath` 使用主机批准根下的相对文件名。只读文件支持 offset、maxBytes、eof 和 nextOffset。覆盖文件需提供 overwrite 或预期 SHA-256，并在本机确认。工作流可用同一个请求标识提交计划和执行。下面先检查文件存在，再读取前 4096 字节。

```json
{
  "action":"plan","vmId":"ubuntu","generation":1,"sessionId":"SESSION","requestId":"read-artifact",
  "steps":[
    {"id":"stat","op":"file.stat","path":"workspace:/out/result.json","expect":{"exists":true}},
    {"id":"read","op":"file.read","path":"workspace:/out/result.json","maxBytes":4096}
  ]
}
```

`wait` 检查连接协商得到的 capability 和 ready，不会代为开机或隐式重连。resume 要求相同目标、代次与步骤定义。无法核实的已执行命令停止续跑。cancel 会阻止后续步骤，已派发动作需另查结果。普通请求默认 30 秒，最多 90 秒。`file.upload`、`file.download` 可显式指定最高 300 秒的 `timeoutMs`。`vm.create`、`vm.clone`、`vm.expand` 可显式指定最高 600 秒。`vm.install`、`iso.fetch` 默认及最高为 600 秒。客户端外层时限须留出返回时间。

### 后台任务

在已配对和已连接的机器上使用 `job.start`，需要 `jobs` 与 `command` 两项权限。Windows 只允许 Bridge 的 `programs` 清单中登记的程序和参数组合。下面以 Linux 为例，两次调用分别使用 `run` 和 `inspect`。

```json
[
  {"action":"job.start","vmId":"ubuntu","generation":1,"sessionId":"SESSION","requestId":"job-1","program":"/bin/echo","argv":["hello"],"durationMs":60000},
  {"kind":"job.status","vmId":"ubuntu","generation":1,"sessionId":"SESSION","targetOperationId":"JOB_ID"}
]
```

用启动返回的 `jobId` 替换 `JOB_ID`。派发结果只说明已提交。继续在原会话查询 `state`、`exitCode` 及输出，`durationMs` 为运行时限，范围 1000 至 1800000 毫秒，默认 60000 毫秒。需要取消时用新的请求号单独申请 `job.cancel`，目标仍是原启动 ID。取消请求、连接中断和来宾程序实际退出需要分别核实。SSH 输出和任务记录的保留范围见 [Linux 后台任务](docs/linux-jobs.md)。

### 指定窗口操作

1. 核对 `connect` 返回的 `capabilities`，需要 `gui` 和 `desktop` 权限。使用 `gui.launch` 指定获准的 `app` 别名并保存返回的 `launchId`。只允许操作当前会话启动的窗口。
2. 使用 `run` 的 `desktop.observe` 获取节点、边界和 `revision`，或用 `desktop.capture` 获取该窗口的 PNG。这两项读取也需要独立审批。输入前结合最新观察结果核对目标。
3. `desktop.act` 需带 `launchId`、`revision` 以及 `actionType`，可选 `click`、`text`、`key`、`drag` 或 `scroll`。按各动作提供节点或客户区坐标等参数。旧版本被拒绝时重新观察。结束后用 `gui.close` 关闭自己的窗口，再断开会话。

Linux 只提供 [GTK 内存编辑器](docs/linux-desktop.md) `editor`，优先使用私有 Xvfb。Windows 需要已解锁的交互桌面、运行中的交互代理和获准的前台窗口。应用必须在 `apps` 中启用 `allowForeground` 与 `allowDesktop`。窗口识别或密码控件检查失败时操作可能被拒绝。两条通道均不接管现有应用或提供整桌面输入。

## 授权、冻结与回退

- 可分配 `inspect,connect,read,write,power,snapshot,command,jobs,gui,desktop,maintenance,manage`。inspect 是其他所有权限的前提。command 能使用授权来宾账户的程序执行能力，文件接口的目录限制不适用于任意命令。使用低权限专用账户。MCP 参数不能增加权限。
- 直接挂起（`power.suspend` 指定 `mode: "hard"`）、硬关机、硬重置、快照回滚或删除、窗口启动与关闭、所有 `desktop.*` 动作、后台任务启动与取消、所有 `vm.*` 和 `iso.*` 变更、维护停机和覆盖操作都会先返回 `APPROVAL_REQUIRED`。Windows Bridge 的 `command` 除 `hostname` 外也需确认。人工在本机终端运行 `.\agent-vmware.cmd approve --id <approvalId>`，核对预览并确认后用原始请求增加 approvalId。一次一项，十分钟有效，内容变化失效。先通过 snapshot.prepare_delete 确认单个节点。没有独立关机证据、快照链异常或目标受保护时无法删除。
- 写请求需唯一 requestId。确认丢失时，先用 inspect.operation 核对 operationId。若标记 EFFECT_UNVERIFIED，该机器写入被冻结。核对实际任务状态、磁盘和客户机结果后由本机操作员执行 `review --vm <vmId> --id <operationId> --note "具体的人工复核依据与结论"`。本地仅保存说明摘要。不能把“没收到回执”理解为允许再次执行。
- 缺省状态目录为 `%LOCALAPPDATA%\Agent_VMware`。可通过 `--home` 指定另一个可信本机绝对路径。各客户端须共享同一目录，才能协调写操作。旧 MCP 和 VMware 图形界面不参与新锁。切换写入口前需停用旧写入口，回滚时先排空任务并冻结未确认结果，再停用新入口、恢复旧配置。不要丢弃状态库或复用旧的审批与会话。
- `disconnect` 释放当前会话。`remove --vm` 只移除本机登记，均不会关机、删除虚拟机或清除快照。删除登记前请复核尚未完成的操作。

## 开发及验证

在 Windows x64 使用 Node 22.23.1 和 npm 10，根目录执行 `npm ci --ignore-scripts --cache .\tmp\npm-cache` 和 `npm test`。发布时选用附带 LICENSE 的官方便携 Node，执行 `npm run release`。打包只从已有本机 npm 缓存建立生产依赖，不包含客户机凭据与个人配置。编译 Windows 组件需要 .NET Framework 4.8，回环联测还需要本机 OpenSSL、OpenSSH 和可访问本机回环端口的测试环境。

构建两份发行包后，用 `node scripts/validate-release.mjs` 验证归档摘要、离线重建和安装目录回归。Windows 验证要求可用的 Python 3，并强制执行 OpenSSH/SFTP、REST TLS 与 Windows Bridge mTLS 三项回环测试。只有原生 Linux 的 Xvfb 交互测试和进程组生命周期测试允许跳过，执行方法见两份 Linux 说明。回环测试范围限于本机协议和组件，真实虚拟机部署、网络及桌面交互需另行验收。

| 资料 | 内容 |
|---|---|
| [Workstation](docs/workstation.md) | 状态证据、快照及限制 |
| [Linux 与 Bridge 客户端](docs/guest.md) | 通道、文件和命令 |
| [实验机管理](docs/fleet.md) | 目录、虚拟硬件、镜像和恢复 |
| [Linux 桌面](docs/linux-desktop.md) | 受控编辑器、窗口截图与动作 |
| [Linux 后台任务](docs/linux-jobs.md) | 进程组、取消、回执和输出边界 |
| [Windows](docs/windows.md) | 双向身份验证、运行与交互范围 |
| [验收矩阵](docs/acceptance.md) | 36 项发现对应实现、测试与验证边界 |
