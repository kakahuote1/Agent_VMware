# Linux 受控桌面

Linux 的 SSH 通道提供一个原生 GTK 3 内存编辑器，别名为 `editor`。它可以直接用作图形交互验收窗口。只支持本通道为当前会话启动的这个编辑器。已有窗口、第三方应用、宿主机桌面和 Wayland 原生窗口都不在范围内。编辑器关闭后内容不保存。

## 依赖和隔离

- 先按 [客户机接入](guest.md) 核对 SSH 主机及来宾身份，使用独立的低权限账号。编辑器要求 Linux、`/usr/bin/python3`、Python 标准库中的 ctypes、GTK 3 及其 GDK、Cairo 和 GdkPixbuf 依赖。无需 xdotool、Python GTK 包或桌面剪贴板。
- 默认优先使用 `/usr/bin/Xvfb`。每个窗口通过 `-displayfd` 分配独立显示，启用随机 X11 认证并禁用 TCP。若已检测到 Xvfb 但服务启动失败，操作会失败，不会改用另一个用户的桌面。
- 仅在没有指定 `xvfbPath` 且缺少系统 Xvfb 时，才会检查 SSH 进程是否已明确获得本地 `DISPLAY=:数字` 或 `:数字.屏幕号` 并能连上该显示。不会猜测显示编号或搜索其他用户的授权文件。该模式会在来宾已有桌面显示新窗口，其他 X11 客户端可能观察它。需要隔离时请确认选择了 `xvfb`。
- 依赖探测只检查可执行文件、动态库及可选的本地 X11 连接。实际启动成功以收到归属和窗口回执为准。缺少必要条件时不会声明可用能力，直接调用可能返回 `DESKTOP_UNAVAILABLE`。不要传入口令或其他秘密，命令参数与窗口内容可能对同一来宾账户可见。

### 使用临时目录中的 Xvfb

当来宾没有系统 Xvfb 时，可以在本地登记的 SSH 配置中增加 `"xvfbPath": "/tmp/avm-tools/usr/bin/Xvfb"`。该路径位于来宾，必须指向已经准备好的可信原生程序。配置更新后重新核对配对信息并建立会话。MCP 动作参数不能覆盖此路径。助手不会下载、安装或替换软件。

- 使用绝对路径，文件名必须为 `Xvfb`，不可直接放在 `/tmp` 或 `/var/tmp` 根下。专用目录及程序应归当前 SSH 用户或 root 所有，禁止组和其他用户写入。上级目录也会逐级检查，仅 root 所有且设置 sticky 位的 `/tmp` 和 `/var/tmp` 可作为公共临时根。
- 拒绝路径中的符号链接、程序硬链接、脚本、非可执行文件和设置了 setuid 或 setgid 位的程序。助手按目录描述符核对并经 `/proc/self/fd` 启动同一 ELF 文件。管理员仍需自行核对程序来源和完整性。
- 文件系统必须允许执行，系统需有适配的动态加载器、库和 X11 键盘配置等依赖。助手不搜索 `PATH`，也不通过 `LD_LIBRARY_PATH` 加载临时库。探测通过只说明文件检查成功，实际可用性还取决于启动结果。
- 显式路径不存在或未通过检查时，探测结果为 `available=false` 且原因是 `XVFB_PATH_DENIED`，不会改用系统 Xvfb 或已登录用户的显示。关闭窗口后，已提供的程序和目录由原提供者管理。

## 调用顺序

1. 使用已配对的 SSH 会话。遵循本地授权流程调用 `gui.launch`，传入 `app="editor"`，记录返回的 `launchId` 和 `backend`。`gui` 仅列出当前会话的启动项，可以按 `launchId` 查询。
2. 用 `desktop.observe` 读取 `launchId` 对应的窗口。结果包括 `revision`、客户区尺寸和两个节点。文本框 `editor` 返回前 2048 个 Unicode 字符、总长度、全文摘要、光标位置、选择锚点和纵向滚动位置。按钮 `clear` 清空内容。
3. `desktop.capture` 只绘制该窗口的 GTK 控件，返回 PNG 的 `base64`、`sha256`、`width`、`height`。为适应 64 KiB SSH 输出，图片超过 45000 字节时会按比例缩小。点击前将图片坐标分别乘以 `clientWidth / width` 和 `clientHeight / height`，取整并核对节点边界。
4. `desktop.act` 要求同一 `launchId` 和最新的 `revision`。动作完成会重新读取界面。即便可见状态未改变，也会产生新版本。`changed` 表示控件状态发生变化。文本动作另行回读全文核验。其他动作若没有观测到变化，`verified` 为假。旧版本返回 `STALE_REVISION`。发生 `EFFECT_UNVERIFIED` 时先核对会话与窗口，不要自动重放输入。
5. 在断开 SSH 会话前用 `gui.close` 关闭自己的窗口。成功回执要求私有 Xvfb 已退出、临时目录已清理，且窗口进程已停止。若忘记关闭，编辑器正常运行时最多存活 10 分钟。强制终止或来宾异常可能遗留临时目录。仅按具体启动项核对清理，勿批量删除。

| actionType | 参数 | 编辑器行为 |
|---|---|---|
| click | `nodeId` 或 `x,y` | 选中编辑器、定位光标或触发清空按钮 |
| text | `text`，可选 `nodeId="editor"` | 指定节点时设置全文，否则在光标位置插入或替换当前选区。每次最多 4096 个 UTF-16 代码单元 |
| key | `key` | 支持 Enter、Tab、Space、Escape、Backspace、Delete、四方向键、Home、End、PageUp 和 PageDown |
| drag | `x,y,toX,toY` | 两端必须位于文本框内，拖选一段文本 |
| scroll | `x,y,delta` | 在文本框内滚动，正值向上，负值向下，绝对值为 1 至 1200 |

在专用 Linux 测试环境中，构建后运行 `AGENT_VMWARE_TEST_XVFB=1 node --test tests/linux-desktop.test.mjs` 可验收真实 GTK 和私有 Xvfb 链路。测试从 `/usr/bin/Xvfb` 或 `AGENT_VMWARE_TEST_XVFB_PATH` 指定的可信程序复制一份到项目 `tmp/` 下的专用目录，校验拒绝链接和不安全权限，再验证实际的启动、交互与关闭。测试目录的文件系统也必须允许执行。默认离线测试覆盖协议、参数和回执校验，原生验收需要另外记录结果。
