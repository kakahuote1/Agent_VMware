# Linux 与 Windows 客户机接入

## 一台机器一个配置

在宿主机用本地 CLI 登记连接配置、选择 VMX 并单独配对。MCP 请求只传入已登记的 VM 标识，不接收任意地址、凭据、SSH 可执行文件或传输根目录。授权只对指定调用方及目标生效。改变配置、重新配对或重启虚拟机后需要重新建立会话。

Linux 配置示例中的路径和别名均为虚构。把 JSON 保存到私有目录，替换为已获准访问的专用工作区。宿主机和来宾的目录都必须先存在。

```json
{
  "kind": "ssh",
  "alias": "lab-linux",
  "workspace": "/home/operator/work",
  "hostRoot": "D:/Lab/Transfers/Linux",
  "maxTransferBytes": 1073741824
}
```

1. 使用可信的本机 OpenSSH 配置登记别名、账户和身份文件。通过独立可信来源核对主机公钥后由本机用户建立受信任记录。可选的 `sshConfig` 与 `knownHosts` 字段接受本地绝对路径。明确指定独立主机密钥文件时不再回退到系统文件。
2. 客户机需提供 SSH、SFTP v3、POSIX shell，可读取 `/etc/machine-id` 和 `/proc/sys/kernel/random/boot_id`。配置时确认连接的别名确实对应目标机器。使用受限账户，并让该账户独占工作目录。`command` 授权允许以该账户启动程序，程序能访问的资源取决于操作系统权限。工作区路径校验只限制文件工具和初始工作目录。
3. 执行本地登记和配对。发布包中的入口为 `dist/cli.js`。将以下参数替换为本机的实际登记项。若已登记则不要重复执行 enroll。pair 和 doctor --check-guest 只对运行中的机器发起连接。

```powershell
node dist/cli.js profile --id linux1 --file D:/Lab/private/profile.json
node dist/cli.js enroll --id vm-linux-01 --alias Ubuntu --vmx D:/Lab/Linux/Linux.vmx --profile linux1
node dist/cli.js pair --vm vm-linux-01
node dist/cli.js doctor --vm vm-linux-01 --check-guest
```

配对时确认 SSH 身份和来宾归属。Linux 的稳定绑定值为紧凑 JSON 数组 `["linux","<machine-id>"]` 的 UTF-8 SHA-256 摘要，第二项取去除首尾空白后的机器标识。该值允许用户独立核对。连接另外绑定别名和启动标识。复制机器时必须为副本分配独立的客户机身份和主机密钥。SSH 工具不修改本机 SSH 设置，不自动接受首次密钥。

Windows v3 使用相同的登记流程，把 SSH 配置换成独立的 Bridge 配置。客户端证书及私钥是本机受保护的 PEM 文件，只登记文件引用。`serverSha256` 是事先确认的服务端证书叶节点 DER 编码的 SHA-256 摘要。示例中的零值不可直接使用。

```json
{
  "kind": "bridge",
  "workspace": "workspace:/",
  "hostRoot": "D:/Lab/Transfers/Windows",
  "host": "192.168.56.101",
  "port": 9443,
  "serverSha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "certFile": "D:/Lab/private/client.pem",
  "keyFile": "D:/Lab/private/client-key.pem"
}
```

Windows 路径的实际根目录由客户机端确定，见 [Windows 客户机](windows.md)。配置只接受单个明确的专用或回环 IPv4 地址。v3 使用双向 TLS 1.2，客户端在发送应用请求前对照预登记证书指纹和有效期。请在证书轮换后重新登记。客户端证书应配置 clientAuth 用途，每台机器独立配对，私钥文件须限制到授权的本机账户。

旧版 `bridge-v2` 只允许向明确登记的目标请求不带凭据的 `GET /health`，不自动跟随跳转，不扫描其他机器。即使 HTTP 收到了响应，也只说明端口有应答。返回 `ready=false` 与 `upgradeRequired=true`，不创建可执行操作的会话。

## 会话与操作

- `connect` 返回当前通道的能力清单和会话标识。SSH 文件操作按会话复用经过认证的 SFTP 连接，每进程最多保留八条，每条同时只执行一个任务。闲置 20 秒释放物理连接，在授权会话仍有效时可按需重建。重建后先重新校验身份。命令独立建立 SSH 执行通道，每次都在来宾侧重新核对机器和启动标识。
- `command` 接收 `program`、`argv`、`cwd` 和 `maxBytes`。Linux 参数按独立字符串传入，标准输出与错误输出分别最多预览 65536 字节，返回实际总字节数和 `truncated`。Windows 只允许客户机清单中明确配置的程序与参数组合。Linux 使用 UTF-8，Windows 还可选择 gbk 或 oem。
- `guest.operation` 可查询 Bridge 的已跟踪操作，返回 `receipt`。客户机命令退出码非零会按失败处理。超时、回执不完整或丢失时，若无法确认远端状态则报告 `EFFECT_UNVERIFIED`，不会自动重放。普通 SSH 没有可验证的远端取消或历史回执，不能把断开传输解释为远端程序已经结束。
- `gui.launch` 和 `gui.close` 限当前连接新建的应用窗口。启动可能影响来宾焦点，须单独审批。关闭时使用启动回执的 launchId。`disconnect` 释放会话，保留机器电源状态。有关窗口采集及输入，请参阅 [Windows 桥](windows.md) 和 [Linux 编辑器](linux-desktop.md)。
- `job.start` 需要 command 和 jobs 授权及单次审批。用同一会话执行 `inspect(kind="job.status",targetOperationId=jobId)` 查询实际结果。启动回执只确认已提交。取消需要另行审批。Linux 失联语义见 [SSH 后台任务](linux-jobs.md)。

## 文件传输约定

| 动作 | 输入与结果 |
|---|---|
| files | 目录路径默认 `workspace:/`。offset 从 0 开始，limit 为 1–256，返回 nextCursor。目录变化时应重新枚举 |
| file.stat | 读取存在性、类型、大小和普通文件的 SHA-256。大文件需要读取内容，受总时限约束 |
| file.read | offset 为字节偏移，maxBytes 为 1–262144。默认 UTF-8，截断时不拆分字符。按 nextOffset 续读直至 eof。二进制请选择 base64 |
| file.write | text 与 base64 只能提供一个。支持空内容。解码后最多 262144 字节 |
| file.upload、file.download | `path` 为来宾工作区路径，`hostPath` 为相对宿主根或根内绝对路径。返回 transferId、bytes、sha256、resumedBytes、verified |

上传与下载均采用最高 256 KiB 的数据块，默认最大文件为 1 GiB，可用 `maxTransferBytes` 进一步限制或调整。下载时先核对本机空间，上传时 Windows 检查来宾剩余空间，Linux 在 SFTP 提供 statvfs 扩展时使用可用容量。远端目录必须已经存在。源、目标及上级目录不允许重定向到其他目录。SFTP v3 无法证明远端文件的硬链接数量。请确保工作区与其他用户或程序的可写区域分离。

默认禁止覆盖。已批准的 `overwrite=true` 可以替换现有文件。`expectedSha256` 将替换约束到特定原文件内容。暂存与目标在同一目录，校验长度和摘要后再提交。SFTP 替换要求 posix-rename 扩展。下载新文件优先使用不可覆盖的硬链接发布，受限的 Windows 文件系统使用同目录非覆盖 File.Move。不会在失败时退回直接改写原目标。外部写入程序不受项目租约控制，应保持目标工作区只有一个写入方。

显式提供 `transferId` 可保留中断时的暂存文件。检查操作回执、确认没有发生提交、核对来源并解除必要的写入阻断后，使用相同会话、相同路径和同一 transferId 发起新请求，使用新的 requestId。上传先验证暂存前缀，下载重新核对源摘要及最终文件摘要。默认临时文件失败后尽可能清理。连接中断、授权到期或提交结果未知时，可能留有未完成的暂存项。仅按具体任务与回执核实后处理，不要批量删除工作区隐藏文件。

## 离线验证

普通测试覆盖输出截断、传输中断、错误回执、原件保护、权限与路径规则、SFTP 帧解析和资源释放。在可运行系统 OpenSSH 的 Windows 测试机上，启用 `AGENT_VMWARE_TEST_LOOPBACK=1` 可运行额外的本地测试。它只监听 127.0.0.1 的临时端口，使用独立的测试密钥和 SSH 配置，结束后清理。Windows 上创建硬链接、目录联接、收紧临时密钥权限需要本地文件系统支持。

同时设置 `AGENT_VMWARE_TEST_LARGE=1` 会增加 100 MiB 往返和 100 轮连接释放。请预留至少两个完整文件的磁盘空间，提前核对内存和 CPU 余量。测试报告中的 CPU 和 RSS 同时包含 Node 客户端及测试服务器，不包含独立 OpenSSH 子进程。回环测试结果不能替代真实来宾、1 GiB 文件或网络中断验收。
