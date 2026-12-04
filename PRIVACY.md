# 隐私政策（Privacy Policy）

> **English summary:** DSH Hub Desktop collects **no personal data**. It contains **no telemetry, analytics, crash reporting, advertising, or auto-update mechanism** — the update check runs only when you click "Check for updates" in Settings. It makes network connections **only to endpoints you explicitly configure or that such a user action targets** — local dsh processes on loopback, SSH hosts you add, remote HTTP/HTTPS dsh instances you register and any HTTP/SOCKS5 proxy you configure for them, the npm registry, npm downloads API, OSV and GitHub for the plugin security check you trigger, the GitHub API for plugin release notes and update checks, and the dsh runtime installer you approve. All application data (registry, credentials, logs, session cookies) stays on your device. The entire source code is public and auditable.

> Plugin version selection and locking add no external service. Verified package caches, operation receipts, nonce claims and unknown-operation quarantine markers stay local. Preparing one scanned package does not make all dependencies offline, and static checks do not guarantee safe plugin or install-script behavior. A missing trusted completion receipt blocks profile writes and starts across Hub restarts; manual recovery requires verifying that all package writers and descendants have stopped and the actual package state is consistent before removing the fixed marker.

本文档说明 DSH Hub Desktop（以下简称"本应用"）的数据处理行为。核心结论：**本应用不收集任何用户个人数据，不包含任何遥测、分析、崩溃上报、广告或自动更新机制**；所有网络连接都只发往**用户明确配置的目标**或**用户主动操作所指向的公开服务**（插件 registry、GitHub），所有数据都只保存在用户自己的设备上。

## 1. 我们不做什么（数据收集）

- 不收集、不上传任何个人身份信息、使用习惯或设备信息。
- 无遥测（telemetry）、无使用统计、无行为分析（analytics）。
- 无崩溃上报（无 `crashReporter`）、无错误日志回传。
- 无广告、无推送营销。
- 无自动更新轮询（应用自身不发起升级轮询；构建时生成 `latest.yml` 仅供签名发布验证。设置页的「检查更新」只在用户点击时读取一次 GitHub Release 列表）。
- 无账户系统，不要求注册或登录本应用。

以上结论可由源码直接核查：整个仓库搜索不到任何遥测/分析 SDK 或第三方统计端点。

## 2. 网络连接（仅用户指定的目标）

本应用会在以下情形发起网络连接，**每一类都对应用户的显式配置或主动操作**：

| 场景                   | 连接目标                                                                                                                                              | 触发方式                         |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 本机实例运行与健康探测 | `127.0.0.1`（回环，dsh 子进程与 SSH 隧道本地端口）                                                                                                    | 用户创建并启动 local 实例        |
| 健康探测               | 实例就绪 URL（仅回环地址）                                                                                                                            | 启动/接管实例时自动              |
| 远程实例               | 用户注册的 HTTP/HTTPS 端点 URL（认证、Cookie 注入均发往该端点）；用户为远程实例配置的 HTTP / SOCKS5 代理服务器                                        | 用户添加 http 实例 / 配置代理    |
| SSH 隧道               | 用户配置的 SSH 主机（经系统 OpenSSH）                                                                                                                 | 用户添加 ssh 实例                |
| 插件管理               | 所选 HTTPS npm registry（`registry.npmmirror.com` / `registry.npmjs.org`，Hub 插件安装源默认国内镜像）；GitHub API（读取插件 Release 更新内容）       | 用户在插件卡主动安装/升级/检查   |
| 插件安装安全检查       | 所选 npm registry（版本元数据与 tarball）、`api.npmjs.org`（近 30 天下载量）、`api.osv.dev`（已知漏洞查询）、`codeload.github.com`（GitHub 来源包体） | 用户确认安装/升级且设置开启时    |
| 检查更新               | GitHub API（`api.github.com`，只读本应用仓库的 Release 列表）                                                                                         | 用户点击设置页「检查更新」       |
| 打开外链               | 系统默认浏览器（协议白名单 http/https/mailto，如 npm/GitHub 页面）                                                                                    | 用户点击链接                     |
| dsh 运行时下载         | dsh 官方发布源                                                                                                                                        | 本地实例首次引导，需用户明确确认 |

除上述用户指定目标外，本应用**不向任何其他联网系统发送数据**。外链一律经协议白名单与域名校验（仅放行 http/https/mailto，拒绝可拉起本地程序的协议）。

插件版本选择与版本锁定不增加新的外部服务：版本目录、精确版本元数据与准备包体仍使用所选 registry；
锁定后的插件不参与更新检查，读取操作状态、取消请求与设置版本锁本身不发起网络请求。
Hub 准备 npm 包体时要求 tarball 与所选 HTTPS registry 同 origin，并拒绝重定向，
不把 registry 元数据中的任意 URL 当作可信下载源。
真正安装与恢复仍由目标 dsh 的官方包操作接口和 pnpm 执行，可能按依赖声明继续下载依赖或构建资源；
复用一个已扫描包体不意味着所有传递依赖离线可用。

上述出网清单描述本应用自身的管理行为，不限制用户运行的 dsh 页面、已安装插件或获准执行的安装脚本。
静态检查不会上传插件源码，也不能保证识别全部恶意脚本、依赖或运行时行为；
完整性验证说明包体与所选来源的证明一致，不等于发布者或包代码天然可信。

## 3. 本地存储（全部保存在本机）

应用数据位于系统用户数据目录（`<userData>`，可用 `DSH_HUB_DATA_DIR` 覆盖）：

- **实例注册表** `registry/instances.json`：实例清单与配置，原子写 + 滚动备份 + 损坏自愈。
- **凭据保险库**：经操作系统安全存储（macOS Keychain / Windows DPAPI，Electron `safeStorage`）加密保存；**仅在用户显式勾选"记住"时才落盘**，取消勾选/忘记即清除。远程实例的代理密码同样只存保险库，不写入注册表。
- **会话 Cookie 分区**：webview 分区的认证 Cookie，仅用于渲染用户实例页面；删除实例时清理。
- **本地隔离空间** `homes/<instanceId>`：本地实例的 dsh 配置与工作数据（用户可删除/移入系统废纸篓）。
- **审计日志与应用日志**：本地文件；凭据类内容（密码、OTP、Cookie、私钥）在写入前一律脱敏。
- **界面状态**：渲染层 localStorage/sessionStorage（仅存界面偏好与确认状态）。
- **插件策略** `plugin-state/<instanceId>.json`：实例级版本锁、更新 / 发布时间快照及启用顺序；只保存在本机。
- **插件操作回执** `plugin-operations/<instanceId>.json`：保留最近 20 条真实阶段、目标包名 / 版本、结果与脱敏错误。
  操作标识绑定的 claims 单独保存在 `plugin-operations/claims/<operationId>.json`，不会随回执列表自动淘汰；
  只保存实例标识和意图 hash，用于绑定实际 profile、来源、目标与确认选项，不保存原始 Git URL、路径来源或其中的秘密。
- **安全检查内存缓存**：报告与可复用的已验证 npm 包体默认有效 10 分钟；包体缓存总预算为 60 MiB，超限淘汰旧条目。
  缓存保存在 Hub 进程内存中，不上传，不是永久的安全放行授权；安装前仍复核包名、版本、完整性和结构。
- **准备包体临时文件** `plugin-artifacts/prepared-*/package.tgz`：位于主进程确定的 `<userData>` 下，
  临时目录按私有权限创建，并写入随机所有权标记；清理时核对真实路径、文件身份与标记，不删除非自有目录。
  可信操作结束后清理；结果未知时延后清理，应用异常退出也可能留下文件。
  10 分钟内存缓存过期不代表磁盘临时文件已被删除，pnpm 自身 store 也不随临时包体删除。

托管包命令会在**实际 dsh profile** 中预先创建私有隔离标记 `.dsh-hub-plugin-quarantine.json`，
因此公共空间的标记可位于 `~/.dsh/profiles/<profile>`，不一定在 Hub 数据目录中。
标记只含 schema、非秘密原因标识、进程 ID 与随机 nonce；不保存密码、OTP、Cookie、私钥或原始命令凭据。
可信完成回执后自动清理；控制器异常死亡、缺少可信回执或取消结果未知时保留，跨应用重启阻止该 profile 的写入与启动。
人工恢复须先确认包写入者及其所有后代已停止，核验实际包 / lockfile / 启用态与版本锁，再显式移除该固定标记并重启 Hub。
不得仅凭控制器 PID 已不存在就删除标记；完整步骤见 [插件结果待确认时的人工恢复](README.md#结果待确认时的人工恢复)。

## 4. 第三方组件

应用基于 Electron（Chromium + Node.js）与 MIT 等开源许可的 npm 依赖构建，全部随仓库锁文件公开。不含任何第三方分析、广告或追踪服务；页面资源全部随包本地加载。

## 5. 可验证性

- 全部源码在 [GitHub 公开仓库](https://github.com/xbzbing/dsh-hub-desktop) 中，包括主进程、渲染层与 IPC 白名单（`src/preload/` 仅暴露 `dshHub.*` 接口）。
- 渲染层启用 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，无法自行发起任意网络请求。
- 主进程出网位置有限且可枚举（第 2 节列表），无硬编码第三方端点。

任何怀疑数据被收集或外传的人，都可以对照源码核查或通过下方联系方式提出。

## 6. 变更与联系方式

- 本政策随应用版本演进；政策变更会同步更新本文档并注明日期。
- 问题与报告：GitHub Issues（<https://github.com/xbzbing/dsh-hub-desktop/issues>）。

_最后更新：2026-12-04_
