# Agent_VMware 1.0.2

一个 Windows stdio MCP 入口管理多台本地 VMware Workstation 虚拟机。主机管理使用 vmrun，可选本机 vmcli 与 VIX 或只读 REST 探针。Linux 接入使用系统 OpenSSH 与 SFTP，Windows 使用包内 Bridge v3。每个客户端有独立进程，同一用户的进程共用本机登记和 SQLite 状态库。工具不按虚拟机数量增加。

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

已配对的 Bridge v3 使用证书连接。宿主 1.0.2 兼容来宾介质 1.0.1。保留原证书、指纹和 Windows 登录策略。首次开机或注销后须先正常登录，桌面控制还要求用户解锁。

1. 读取 `inspect.status` 并核对机器与代次。仅在明确允许恢复且状态为 `suspended` 时调用一次 `power.start`，指定 `resume:true`。该参数禁止在已关机或挂起证据缺失时冷启动。
2. 确认返回 `powerVerified:true` 和 `running`，使用最新代次执行 `connect`，指定 `channel:"bridge"`、`autoStart:false` 和 `waitForReady:true`。可用 `timeoutMs:60000` 为网络和时钟恢复留出时间。就绪回执见 `readiness`。
3. 用新会话执行 `file.stat` 读取 `workspace:/`，退出前 `disconnect`。桌面能力单独看 `interactive`。遇到 `POWER_UNVERIFIED` 先核查状态，旧会话过期时重新连接。
4. 外层客户端可用 `scripts/mcp-result.mjs` 的 `mcpResult(reply)` 解析结构化结果和旧版文本响应。外层拒绝、取消和无效回复均按失败处理。保留审核原因，停止自动操作，核对实际状态和操作记录。禁止根据无法解析的回执重放电源命令。

## 如何调用

| 工具 | 用法 |
|---|---|
| `Agent_VMware_find` | 查询 machines、profiles、capabilities、operations。传 op 可取严格的动作参数表 |
| `Agent_VMware_inspect` | doctor、status、hardware、tools、connection、variable、snapshot.tree、snapshot.health、operation、transfer、guest.operation、files、file.stat、file.read、gui |
| `Agent_VMware_run` | connect、disconnect、power.*、snapshot.*、command、file.write、file.upload、file.download、gui.launch、gui.close、job.cancel、bridge.maintenance |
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

`wait` 检查连接协商得到的 capability 和 ready，不会代为开机或隐式重连。resume 要求相同目标、代次与步骤定义。无法核实的已执行命令停止续跑。cancel 会阻止后续步骤，已派发动作需另查结果。工具默认 30 秒，单次最多 90 秒。独立的 file.upload、file.download 可显式指定最高 300 秒的 timeoutMs，客户端外层时限须留出额外返回时间。长时间运行的独立远程作业只有后端具备回执时才能核对。SSH 断开无法证明远程任务已经停止。

## 授权、冻结与回退

- 可分配 `inspect,connect,read,write,power,snapshot,command,gui,maintenance`。inspect 是其他所有权限的前提。command 能使用授权来宾账户的程序执行能力，文件接口的目录限制不适用于任意命令。使用低权限专用账户。MCP 参数不能增加权限。
- 直接挂起（`power.suspend` 指定 `mode: "hard"`）、硬关机、硬重置、快照回滚或删除、GUI 动作、维护停机和覆盖操作会先返回 APPROVAL_REQUIRED。人工在本机终端运行 `.\agent-vmware.cmd approve --id <approvalId>`，核对预览并确认后用原始请求增加 approvalId。一次一项，十分钟有效，内容变化失效。先通过 snapshot.prepare_delete 确认单个节点。没有独立关机证据、快照链异常或目标受保护时无法删除。
- 写请求需唯一 requestId。确认丢失时，先用 inspect.operation 核对 operationId。若标记 EFFECT_UNVERIFIED，该机器写入被冻结。核对实际任务状态、磁盘和客户机结果后由本机操作员执行 `review --vm <vmId> --id <operationId> --note "具体的人工复核依据与结论"`。本地仅保存说明摘要。不能把“没收到回执”理解为允许再次执行。
- 缺省状态目录为 `%LOCALAPPDATA%\Agent_VMware`。可通过 `--home` 指定另一个可信本机绝对路径。各客户端须共享同一目录，才能协调写操作。旧 MCP 和 VMware 图形界面不参与新锁。切换写入口前需停用旧写入口，回滚时先排空任务并冻结未确认结果，再停用新入口、恢复旧配置。不要丢弃状态库或复用旧的审批与会话。
- `disconnect` 释放当前会话。`remove --vm` 只移除本机登记，均不会关机、删除虚拟机或清除快照。删除登记前请复核尚未完成的操作。

## 开发及验证

在 Windows x64 使用 Node 22.23.1 和 npm 10，根目录执行 `npm ci --ignore-scripts --cache .\tmp\npm-cache` 和 `npm test`。发布时选用附带 LICENSE 的官方便携 Node，执行 `npm run release`。打包只从已有本机 npm 缓存建立生产依赖，不包含客户机凭据与个人配置。编译 Windows 组件需要 .NET Framework 4.8，回环联测还需要本机 OpenSSL、OpenSSH 和可访问本机回环端口的测试环境。

| 资料 | 内容 |
|---|---|
| [Workstation](docs/workstation.md) | 状态证据、快照及限制 |
| [Linux 与 Bridge 客户端](docs/guest.md) | 通道、文件和命令 |
| [Windows](docs/windows.md) | 双向身份验证、运行与交互范围 |
| [验收矩阵](docs/acceptance.md) | 36 项发现对应实现、测试与验证边界 |
