# Workstation 本机电源查询助手

`vix-power.exe` 用于区分运行和暂停。Workstation 26 实测在这两种状态下均可能返回 `PowerState=on`。助手依据 [VMware 公开的 VIX C 接口](https://github.com/vmware/open-vm-tools/blob/master/open-vm-tools/lib/include/vix.h) 读取属性 129，并同时校验 VIX 返回的 VMX 路径。调用只建立本机句柄、读取属性和释放资源，不请求客户机登录或执行电源操作。

## 构建与检查

源码构建需要 x64 Windows、项目要求的 Node.js 和 PATH 上的 x64 MinGW-w64 GCC。脚本检查编译器目标，并固定 PE 时间戳和随机种子。同一套编译器和系统库可在不同项目路径下复现。发布包已包含可执行文件，运行时不需要 GCC。

```powershell
node native/build.mjs
node --test tests/vix-helper.test.mjs
.\dist\vix-power.exe --self-test
```

`--self-test` 离线检查 4097 种状态位组合，不加载 VMware 组件。`--verify-library <vmcli.exe 绝对路径>` 离线检查签名和签名者，不加载 DLL，不访问虚拟机。签名校验只用本机信任缓存，不在线查询证书吊销信息。

## 运行约束

宿主适配器以单独参数传入 `--query-local`、已登记的 vmcli 路径和 VMX 路径。两个路径都须位于本机固定磁盘，采用标准 Windows 绝对路径，长度小于 260 个 UTF-16 代码单元。任何一级重解析点都会阻断请求。运行前应由宿主确保 VMware 安装目录和 MCP 安装目录仅受可信用户控制。

助手要求同一目录内的 `vmcli.exe`、`vix.dll`、`libcrypto-3-x64.dll`、`libssl-3-x64.dll`、`zlib1.dll` 和 `libxml2.dll` 全部通过 Windows 签名信任检查，签名者名称和组织须匹配 Broadcom Inc 或 VMware, Inc.。依赖文件逐一按绝对路径加载，其他 DLL 搜索仅限 System32。不兼容的安装布局会拒绝查询。发布包不包含 VMware 的文件。

成功时标准输出只有一个 JSON 对象。例如 `{"powerFlags":520,"powerState":"paused"}`。暂停位为 `0x200`，运行位为 `0x8`，Tools 运行位为 `0x40`。未知标记、操作进行中和状态冲突均停止判定。

| 退出码 | 含义 |
|---|---|
| 0 | 已验证 |
| 2 | 参数、路径或运行环境无效 |
| 3 | VIX 读取失败或目标路径不匹配 |
| 4 | 状态位不确定 |
| 5 | 必要文件缺失、不可读或签名未通过 |
| 6 | 依赖加载或接口解析失败 |
| 124 | 达到 5 秒看门狗上限 |

非零退出码不能用作任何电源状态证明。上层应独立设置截止时间，对已派发的写入保留待核验状态。
