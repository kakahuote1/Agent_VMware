# 管理独立的 Workstation 实验机

这些操作只管理指定专用目录中的关机实验机。创建空白机器、完整克隆、调整硬件和挂载光盘均不会自动开机。自动安装另走 `vm.install`，需要单独审批。

## 启用与范围

通过本机管理命令 `fleet-init --root E:\VM-lab --clients operator` 设置 `fleet.root` 和 `fleet.clients`。根目录应为预先创建的本地绝对目录，仅允许可信的本机管理员写入。以下配置片段中的路径和调用方仅作示例。

```json
{
  "fleet": {
    "root": "E:\\VM-lab",
    "clients": ["operator"]
  }
}
```

安装目录中的 `vmrun.exe` 与 `vmware-vdiskmanager.exe` 必须配套使用。建议将本机 `vmcli.exe` 的绝对路径写入 `vmcli`，以便独立确认新机器的关机状态。如果配置了优先使用的 REST 探针，该服务也须能识别新 VMX。缺失或矛盾的电源证据均会阻断验证。

- 机器路径固定为 `machines/<vmId>/<vmId>.vmx`。创建时可以新建 `machines`，已有的目标目录一律保留。源机路径和 UUID 必须匹配唯一登记项。
- 镜像先放入 `media`。操作参数只接收单层 ISO 文件名，允许英文字母、数字、下划线、连字符和非首位的点。禁止请求指定绝对路径、脚本、工具或宿主设备。
- 系统盘使用 `scsi0:0` 上的单文件稀疏 VMDK。检查文件头、总扇区数和内嵌描述符，要求唯一可写区段指向同一文件且没有父盘。多盘、分卷、外部盘、原始设备、加密盘和链接克隆均不能直接修改。
- 禁止路径经过符号链接或联接，设备文件不接受硬链接。目录出现快照、待合并状态、锁、挂起文件或其他 VMX 时停止。使用期间请勿在 Workstation 界面或其他程序中并行更改机器。
- 新建和完整克隆的机器会向 `fleet.clients` 中列出的每个客户端授予 `inspect`、`power`、`snapshot`、`manage`。克隆不继承源机的客户机连接配置或配对信息。

## 调用顺序

1. 用 `Agent_VMware_inspect` 查询 `{"kind":"fleet","vmId":"_fleet"}`，读取当前 `generation`。创建机器、获取安装镜像和自动安装使用这个管理入口。克隆及其他已有机器操作使用源机的 `vmId` 和最新 `status.generation`，调用方还需该机的 `inspect` 与 `manage` 权限。
2. 通过 `Agent_VMware_find` 的 `kind=operations` 和具体 `op` 核对参数。下表列出 `Agent_VMware_run` 各操作的专有字段。每次变更都要另带对应的 `vmId`、`generation` 和唯一 `requestId`。
3. 首次请求返回 `APPROVAL_REQUIRED`，在本机独立核对审批预览。在授权后保持原参数并附加 `approvalId`。不得跨客户、机器、代次或操作复用审批。
4. 核实 `phase=verified` 及对应的配置字段。新建和克隆成功后检查新登记项，使用新目标前先查询其状态。关联的操作记录仍按原请求的 `vmId` 和 `operationId` 查询。

| action | 专有字段 | 结果与限制 |
|---|---|---|
| `vm.create` | `newId`、`guestOS`、`cpus`、`memoryMB`、`diskGB` | 创建硬件版本 20 的空白实验机。可选 `firmware` 为 `bios` 或 `efi`，默认 BIOS。可选网络字段同下，默认禁用网卡 |
| `vm.clone` | `newId` | 使用 `vmrun clone full`，验证独立磁盘容量和新 UUID。清空网卡及挂载镜像，保留源机。客户机内部帐号和密钥会随磁盘复制，联网前须独立处理 |
| `vm.configure` | `cpus`、`memoryMB` 至少一项 | 1 到 32 个 vCPU，内存 256 到 131072 MiB，按 4 MiB 递增 |
| `vm.expand` | `diskGB` | 填最终容量，单位 GiB，最大 2048，必须大于现有容量。核对 `previousDiskGB` 和 `diskGB`，客户机分区和文件系统保持原状 |
| `vm.network` | `network`、可选 `index` | 仅重建所选网卡，编号 0 到 9，默认 0。可选 `disabled`、`hostonly`、`nat`、`lan`。仅 `lan` 需要 `segment` |
| `iso.mount` | `iso`、可选 `slot` | 挂载到 SATA 光驱 0 或 1，默认 0。光驱 0 有镜像时将引导顺序设置为光驱优先 |
| `iso.eject` | 可选 `slot` | 选择 0、1 或 `"all"`，默认 0。移出光驱 0 后改为硬盘优先，保留 ISO 文件 |

创建时可用 `iso` 指定安装光盘，用 `seedIso` 指定另一张引导配置盘，`serial=true` 将串口输出固定到机器目录的 `serial.log`。挂载结果以 `opticalSlots` 为准。主机不会执行安装介质内的命令。

使用 `vm.install` 创建的 Alpine 无盘模板依赖启动镜像和配置盘，工作目录保存在独立虚拟磁盘上。请保留这两张光盘。完整克隆会移除光盘，复制后的磁盘本身无法直接引导该模板。

网卡启用时使用 e1000e 和生成的 MAC。LAN 区段标识由专用根目录和 `segment` 共同决定。只设置目标 VMX 的网卡字段，不改变宿主 VMnet、DHCP、NAT 服务或防火墙。配置回读不能证明客户机实际连通性或网络隔离效果。

## 故障与恢复

每次变更只派发一次，探针、变更和回读共用请求截止时间。派发后的错误、超时、取消和后检矛盾均报告 `EFFECT_UNVERIFIED`。先查原始操作回执，核对磁盘、配置与实际电源后再按本地复核流程处理。不得更换请求号重试未核实的写入。

| 回执中的 rollback | 本机恢复方式 |
|---|---|
| `restore_offline_vmx_backup` | 配置写入会先保存同目录的 `before-<UUID>.vmx.bak`。确认关机、身份一致、没有快照和锁后，核对 `backup` 文件存在及内容，再由管理员恢复。失败回执中的文件名可能尚未落盘 |
| `restore_offline_disk_backup` | 扩容前另行保留经过核对的完整离线磁盘备份。工具不会自动备份或缩小磁盘，VMX 备份无法恢复容量 |
| `review_new_directory` | 创建或克隆失败时保留可能已生成的目录。核实登记与 VMX 后由管理员处置，不会自动覆盖或删除 |

## 验证范围

`tests/fleet.test.mjs` 用合成磁盘头、嵌入描述符与 VMware 命令替身检查七项操作、路径、身份、锁、快照、电源冲突和失败后的派发次数。文件系统禁止创建硬链接或联接时，相关测试会标记跳过。

`tests/fleet-engine.test.mjs` 使用内存状态库检查审批、调用方权限、自动登记和回执，`tests/fleet-alpine.test.mjs` 使用离线样本检查安装介质缓存、模板、引导配置、种子包和串口身份。缓存命中测试使用小型替代数据，不下载官方镜像。

在 Windows 本机的一次性离线目录中，使用真实工具创建了 1 GiB 空白磁盘及双光驱实验机，确认独立电源探针返回关机。将 2 个 vCPU 和 1024 MiB 调为 4 个 vCPU 和 2048 MiB，完成完整克隆，核对新 UUID 和空光驱。逐项回读了 LAN、NAT、Host-only、禁用网卡及移除和重新挂载 ISO 的配置。原盘扩至 2 GiB 后，克隆盘仍为 1 GiB。该轮没有开机、运行客户机程序或验证实际网络流量。测试目录已清理。
