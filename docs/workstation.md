# VMware Workstation 驱动

驱动只接受已解析的本机 VMX 路径和固定操作名。MCP 使用者通过登记项选择机器，无需提供宿主机路径。权限、机器代次、写租约、审批和事故冻结由宿主协调层管理。此处的 `Workstation` 是内部适配器，不能作为独立的授权边界。

## 清单与状态证据

- 自动读取当前 Windows 用户的 `%APPDATA%\VMware\inventory.vmls`，按文件自己的 `.encoding` 解码。每份 VMX 和 VMSD 单独解码，支持 UTF-8、GBK、windows-1252 等编码。离线项、缺失项仍可见。候选发现不自动登记、连接或开机。
- 单个元数据文件最多 8 MiB，只读常规文件。路径必须是本地绝对路径。身份来自 `uuid.bios`，不能依靠显示名、IP 或清单序号认领写权限。读取 VMX 摘要时不会返回任意原始键、网卡 MAC、虚拟磁盘完整路径或共享目录宿主路径。
- 运行列表只认可完整的受支持标题、数量及绝对 VMX 路径。未知语言、编码损坏、截断、数量不一致或重复路径均阻断基于该列表的写入。VMX 中的 `cleanShutdown` 标记不能独立证明机器已关机。
- `inspect.variable` 仅读取 `runtimeConfig` 下的 `displayName`、`guestOS`、`memsize`、`numvcpus`、`firmware`、`virtualHW.version` 和三个 `powerType` 字段。客户机环境变量不在范围内。
- `inspect.connection` 返回 vmrun 能验证的 IP 地址。多地址按来源返回，不自动用于重新绑定 SSH 或 Windows Bridge。发现运行中的虚拟机不能证明 VMware Tools 已就绪，也不能证明已登录客户机。vmrun 明确报告该目标 Tools 未运行时，驱动返回 `GUEST_TOOLS_NOT_RUNNING`。明确报告无法取到 IP 时，驱动返回 `GUEST_IP_UNAVAILABLE`，保留操作名及退出码，不回显原始输出。可先检查 Tools 就绪状态和客户机网络，再单独查询 IP。

| powerState | 最低证据 | 下一步 |
|---|---|---|
| running | 完整运行清单包含该路径，与独立证据无冲突 | 使用 Tools 或已登记客户机通道检查业务可用性。没有独立探针时 `pauseDistinguished=false`，仍可能处于暂停态 |
| paused | 独立探针明确报告暂停 | 使用 `power.unpause` |
| suspended | 未列入运行清单，且 VMX 引用有效本地 VMSS 或与当前节点唯一匹配的只读 VMSN。启用独立探针时还须确认挂起 | 只有 `power.start` 并显式传 `resume:true` 才能恢复 |
| powered_off | 独立探针确认关机、完整运行清单中不存在、无挂起指针或相关锁及 VMSS 残留 | 可按策略执行关机状态下允许的操作 |
| not_listed | 完整运行清单未列出目标，也无挂起或锁证据 | 不具备关机证明。只有用户要求启动时才传 `acknowledgeNotListed:true` |
| unknown | 状态源冲突、文件残留、超时、清单无法验证或独立探针失败 | 只读核对 VMware 界面及状态源，禁止自动重试写入 |
| missing 或 inaccessible | VMX 缺失、不可读或无法解析 | 修复登记或访问问题，不能据此推断已关机 |

## 可选独立电源探针

驱动始终读取本机 VMX 与 vmrun 运行清单。宿主机可额外提供 Workstation 自带的 `vmcli.exe` 本地绝对路径。驱动只执行 `vmcli.exe <VMX> Power query -f json`，不通过 shell，不接受 MCP 请求提供可执行文件路径或额外参数。单次查询使用本次调用剩余时间，最多 5 秒，输出上限 64 KiB。只读取 JSON 中唯一明确的 `PowerState`，不根据 `cleanShutdown` 或 `isGuestRebooted` 判断当前状态或重启结果。命令失败、输出截断、字段冲突或状态无法识别时均阻断写操作。

Workstation 26.0.1 实测在暂停和运行时均可返回 `on`。遇到 `on` 或 `paused` 时，包内 `dist/vix-power.exe` 使用本机只读 VIX 电源属性复核 VMX 身份和暂停位。宿主 1.0.2 为 VIX 的 5 秒看门狗和进程收尾单独预留最多 5.5 秒，所有阶段都受本次请求的原始截止时间约束。独立进程只允许使用指定安装目录中通过签名与发布者检查的组件，检查依赖本机证书缓存。缺少组件、签名或状态校验失败时返回未知状态。源码构建另需 PATH 中的 x64 MinGW-w64 GCC，便携包已内置助手。

普通状态读取在明确超时且剩余时间足够时，重新核验 VMX 身份并完整复查一次。取消、身份变化、冲突和不受信任的输出不会触发复查。状态回执的 `evidence` 包含尝试次数、总耗时和失败时的阶段、原因及可用的退出码。复查后可查看 `firstFailure`。原生助手超时且无输出时，退出码 124 作为看门狗超时处理。

已确认运行的会话遇到连续超时，若清单没有显示目标已离线，将暂时阻止使用原会话和提交变更，清除待用审批。再次确认运行后可使用仍在有效期内的会话。实际电源变化、身份变化和证据冲突仍会使旧会话失效。操作已派发且结果不明时仍按 `EFFECT_UNVERIFIED` 冻结，查询状态无法代替复核。

若已显式提供任一 REST 环境变量，驱动优先使用该服务。凭据缺失、地址不合规或请求验证失败时不会改用 vmcli。两种探针都未配置时，驱动仅依据 VMX 与 vmrun 作出有限判断。不要在项目文件、安装包、命令参数或工具请求里写入认证材料。

| 宿主环境变量 | 含义 |
|---|---|
| `AGENT_VMWARE_REST_URL` | 已有服务的 HTTPS 来源，仅限 127.0.0.1 或 IPv6 回环地址 [::1]，可指定端口。无路径和尾部斜线 |
| `AGENT_VMWARE_REST_AUTH` | 由本机受保护的启动器在运行时注入的 Basic 凭据载荷，不带协议前缀。Base64 文本仍属敏感信息，不能作为加密存储 |

驱动不会启动 vmrest，不会变更网络、忽略证书错误或跟随跳转。仅使用 [Workstation Pro 清单接口](https://developer.broadcom.com/xapis/vmware-workstation-pro-api/latest/api/vms/get/) 匹配唯一 VMX 路径和唯一 ID，再通过 [电源状态接口](https://developer.broadcom.com/xapis/vmware-workstation-pro-api/latest/api/vms/id/power/get/) 核对状态。支持的字段值见 [VMPowerState](https://developer.broadcom.com/xapis/vmware-workstation-pro-api/latest/data-structures/VMPowerState/)。TLS 证书必须能由当前 Node 运行时验证。已配置但无法验证时保持阻断，不能无提示退回较弱证据。

## 电源操作

所有步骤共用同一截止时间。启动使用 `nogui`。操作已达到目标时不重复派发。可选 `waitForIp:true` 只影响启动后的 IP 等待。已确认启动而 IP 尚未取得时，结果包含 `powerVerified:true` 与 `ip.ready:false`，后续仅需复查连接。

停止和重置默认使用 `soft`，不自动改用 `hard`。硬操作走独立审批。没有独立电源探针时，可以显式停止机器，但从运行列表消失仍返回 `EFFECT_UNVERIFIED`。暂停与解除暂停都需要独立探针。派发动作时更新代次并使已有会话失效，恢复后应使用新的代次重新连接。

`power.suspend` 省略 `mode` 时沿用 vmrun 的默认挂起方式。显式选择 `mode:"soft"` 时可能因 VMware Tools 正在处理其他状态变化而失败。已派发的请求失败后按 `EFFECT_UNVERIFIED` 处理，先核对真实电源和检查点状态、解决待核实操作。若确认机器仍在运行，可经单独审批显式选择 `mode:"hard"` 直接挂起。驱动不会自动升级或重试，也不会以关机替代挂起。只有挂起证据满足上表条件后才确认成功。

重置前后需对比同一目标的启动标识。标准 Workstation REST 电源状态与 vmcli 查询都无法证明操作系统完成重启。在未接入独立启动标识的环境中，默认返回 `BOOT_PROBE_REQUIRED`。只有明确接受结果待核实时才可传 `acknowledgeUnverified:true` 派发一次。此时即使虚拟机显示运行，也返回 `EFFECT_UNVERIFIED`。宿主机随后冻结这台机器的写权限，须在本地复核。

## 快照

1. 先查 `snapshot.tree` 或 `snapshot.health`。vmrun 提供未修剪名称的平面清单，VMSD 提供节点 UID、父子关系、当前指针和创建信息。驱动核对名称多重集、节点数、UID 唯一性、完整祖先链及合并标记。链一致性与当前是否允许变更分别显示。
2. 缺少元数据时保留只读能力。首次建链须在 Workstation 里确认无现有快照及待合并工作后由用户建立，禁止代写 VMSD。名称支持现有中文、前导连字符及空格。底层 vmrun 无法唯一定位的同名分支禁止写入。
3. 创建和恢复须给出 `purpose`、`necessity`、`changeTarget`、`recoveryTarget`。用途支持 `before_risky_change`、`before_untrusted_execution`、`before_toolchain_change`、`recovery_checkpoint`、`rollback_recovery`。填写具体变更对象和恢复目标，不能仅给出笼统理由。恢复须带上已核对的 `name`、`nodeId`、`treeVersion` 并经独立审批。
4. `REcomplete` 始终受保护，可作为必要的恢复目标。宿主机可通过 `SNAPSHOT_PROTECTED_NAMES` 追加以逗号分隔的保护名。不能覆盖或删除保护节点。删除前需有明确关机证明，执行 `snapshot.prepare_delete` 取得绑定具体节点和树版本的预览。仅允许单次独立授权删除单节点，永远不传递递归参数。
5. 正式执行前会再次核对电源、启动证据、VMSD 树版本和 VMX 身份，再由协调层决定是否派发。外部 VMware 界面不受 MCP 租约约束，操作期间仍应避免并行修改。创建必须恰好增加一个符合预期的新子节点。恢复必须核对原树保留和当前指针切换，若原指针已在目标上，仅凭现有证据无法确认同节点恢复。删除必须核对指定节点消失、其余节点保留、子节点重挂及当前指针正确。
6. 快照写入成功后，若仍是原树或清单尚未同步，在剩余时限内最多额外读取三次。只发一次变更请求。复核身份或树变化不符时阻断写入。
7. 退出码异常、超时或后检证据不足时上报 `EFFECT_UNVERIFIED`。此类回执不能用于重放。检查实际虚拟机、快照链、操作号及脱敏记录后，按本地恢复流程处理，不能通过删除快照“修复”事故。

## 回归范围

`tests/workstation.test.mjs` 采用本机临时合成元数据、注入式 vmrun 响应和独立探针替身，覆盖 V01–V12 及 E01–E05。它不启动虚拟机、不需要本机帐号和 VMware 服务。进程间写入、故障后隔离、审批过期与代次撤销另见 `tests/state.test.mjs`。离线替身测试不构成真实 REST 服务或快照删除验收。

1.0.0 曾做过 Workstation 26.0.1 的宿主机只读联测。驱动识别全部 4 条清单记录与挂起证据，运行清单和快照清单共 8 次查询均正常返回。3 台有快照的机器分别匹配 1、1、3 个节点，当前 UID 均存在，三级链中的两条父子关系和一个保护节点均得到识别。第 4 台报告 0 个节点，其 VMSD 为空，按缺少建链证据处理。该轮只读联测没有登录客户机或修改这些机器和快照。1.0.1 的逐台复测和独立机结果见[实机验收](acceptance.md)。
