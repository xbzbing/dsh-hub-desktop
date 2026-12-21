# DSH Hub Desktop

[English](README.en.md)

![dsh-hub-desktop](design/banner/dsh-hub-desktop-banner-zh.png)

> 个人小玩具，主要解决在使用远程开发机的场景下，文档页面和 `dsh` 页面来回切换有点乱的问题。
> 刚好我的`OpenCode-go`和`mimo-code-plan`都要到期了，于是使用 OpenDesign 设计原型，用 `dsh` 实现出来，然后就有了 `DSH Hub`。
> 累计消耗`dsh`有 395 轮，7784 步，1528M token。

个人使用的 Electron 桌面工具：统一管理多个 **dsh**（DeepSeek Harness）实例 —— 本地进程、SSH 隧道、远程 HTTP 直连三种形态一站管理。认证对接 dsh-auth-gateway 协议（密码 + TOTP + HttpOnly Cookie 注入），支持凭据保险库与已存密码静默登录。

由于没有苹果开发者账号，因此无法打包可信的 App，需要`clone`代码仓库并通过`pnpm dist:mac`来编译 App。

## 分发与隐私

Windows 安装包当前**未经代码签名**，首次运行会出现 SmartScreen「未知发布者」提示（点「更多信息 → 仍要运行」继续）；可用 Release 附带的 `SHA256SUMS.txt` 校验完整性。macOS 不提供官方二进制，需从源码构建。

隐私政策见 [PRIVACY.md](PRIVACY.md)：本应用不收集任何个人数据，无遥测上报，网络连接仅发往用户配置的目标，以及用户主动操作指向的公开服务（插件 registry、GitHub Release）。

## 功能特性

- **实例统一管理**：注册表本地落盘（原子写 + 滚动备份 + 损坏自愈 + 版本迁移）；
  向导式创建 → 启动 → 详情页启停 / 编辑 / 开窗 / 删除
- **三种传输**：统一状态通道，启停 / 开窗按 transport 分发
  - `local`：spawn 本地进程
  - `ssh`：隧道，看门狗指数退避自动重连
  - `http/https`：远程直连，可选 HTTP / SOCKS5 代理（SOCKS5 仅支持无认证代理）
- **本机实例自动重启**：实例详情「连接方式」下方的「实例管理」可开启「进程意外退出时自动重启」，
  切换即保存；按 1s→2s→4s…（上限 30s）退避拉起，稳定运行 60s 后重置，
  连续 5 次未能就绪则停止并提示排查；手动停止、删除实例、接管外部进程或退出应用都会取消待执行的重启
- **本机管理面板**：运行环境与连接设置分栏，窄窗口改为单栏；版本检查、升级与重试在固定区域切换，
  不新增操作行。数据目录通过「打开实例目录」访问，不展开显示长路径；运行命令默认折叠，
  可展开查看和选择复制。端口仅出现在连接地址；目录和断开工作区入口位于运行环境卡片，
  连接卡保留浏览器打开和复制 token；自动管理说明收进问号提示，开关切换即保存
- **认证一体化**：网关五态探测识别（登录页 / OTP / onboarding / API 401 / 无需登录）；
  认证面板全状态流（密码 → 6 位 OTP / 备份码 → 锁定倒计时）；
  **已存密码静默登录**（勾选「记住密码」后，重启 / 会话失效无需重输密码 —— 密码绝不跨进程传递）
- **webview 集成**：分区 Cookie 注入（先注入再 loadURL）、302/401 请求拦截、会话失效信号驱动重登
- **页内查找**：工作区打开时按 ⌘/Ctrl+F（或「编辑 → 查找」）在顶栏打开查找条，
  实时显示命中数并支持上一个/下一个；Esc 关闭并清除高亮。页面自己处理该快捷键时
  （如 dsh 面板里的文件预览、Diff 查找）优先由页面响应，页面未处理才打开顶栏查找条
- **实例页面下载**：会话导出等下载每次都弹系统保存对话框，默认路径为系统下载目录下的清洗文件名
  （重名自动编号）；下载中断发系统通知，渲染层不能指定保存路径
- **凭据保险库**：默认不记住密码和登录态；在实例详情显式勾选后才写入系统钥匙串（safeStorage），取消勾选 / 忘记即时清除；
  只在首次实际读写凭据时才访问钥匙串；需认证的远程代理密码同样只存保险库，不写入注册表或日志
- **审计日志**：显式白名单投影，绝不落凭据
- **SSH 安全**：TOFU 主机指纹确认（首次信任 / 变更一律拒绝），口令经内存通道瞬时传递
- **插件管理**：在实例详情列出该实例环境已装插件（图标 / 名称 / 版本 / npm / GitHub / 安装来源），
  支持搜索、后台安装、检查较新版本、选择精确版本、版本锁定和卸载；本机路径与 GitHub 来源不查 npm 更新。
  运行中的安装 / 升级 / 卸载调用 dsh 官方插件管理服务，不要求停止整个实例；
  按官方实际回执区分已生效、需重启或配置被覆盖，元信息与操作提示按界面语言本地化
- **安装前安全检查**：解析版本后静态检查来源/发布者、包体完整性、安装脚本、代码特征、名称仿冒与已知漏洞；
  哈希或包名与元数据不符、包内路径穿越直接阻止，其余提醒（含代码特征与恶意包通告）确认「仍要安装」后放行；可在设置中整体关闭
  凭据读取特征要求敏感路径关联到文件访问的路径参数，说明文案和独立脱敏名单不算读取。
  「疑似读取凭据并外发」仍是敏感访问与同文件网络能力的启发式共现，不证明真实发送；动态路径、跨文件值和复杂控制流不保证识别，超出分析预算会标明部分扫描。
- **托盘 / 通知 / 自启**：可配置
- **检查更新**：设置页从 GitHub 最新 Release 检查新版本（当前版本 vs 最新版本），结果就在按钮右侧；
  发现新版本弹出更新说明（版本、发布日期与 Markdown 更新内容），可直接打开发布页；网络失败走提示

|                                            |                                                  |
| :----------------------------------------: | :----------------------------------------------: |
| ![亮色主题](docs/images/home-overview.png) |  ![实例详情](docs/images/instance-details.png)   |
|                 _实例总览_                 |              _实例详情 · 插件管理_               |
| ![实例详情](docs/images/instance-show.png) | ![收起侧边栏](docs/images/sidebar-collapsed.png) |
|                _实例详情页_                |             _侧边栏收起 · 图标模式_              |

## 插件版本与安全更新

### 选择版本与锁定

- 「检查更新」读取所选 npm 源中**严格高于已装版本**的版本目录，最多展示 20 个较新版本，
  列出发布时间、标签、弃用状态、bundle 声明与实际目标 dsh 的兼容性。默认隐藏预发布版本；
  有候选时优先选择兼容、未弃用且声明 bundle 的稳定版本，不把 `latest` 标签直接当作安装目标。
- 兼容性优先读取 `engines.dsh`，未声明时检查全部 DSH peer；无法准确判断显示「未知」，不能直接安装。
  不兼容版本需要对**精确插件版本与 dsh 版本组合**明确确认风险，安全检查的结构性阻止仍不可绕过。
- 点击「锁定版本」保存当前版本；锁定后不发起该插件的更新检查，也不能通过普通升级或 npm 重装入口替换。
  「检查全部」跳过锁定项，解除锁定后才能继续检查与更新。锁定不阻止卸载，成功卸载会清除对应版本锁和更新标记。
  GitHub / 本机路径来源的版本由原来源维护，不参与 npm 版本目录；已确认的来源包也不能借来源安装绕过已有锁定。
- 插件行的更新、锁定与卸载按钮采用相同的 29px 高度；禁用状态与来源说明不会假扮成可操作按钮。

### 操作阶段与生效时机

1. **准备**：复核精确包名、版本、bundle、兼容性和安全检查，取得并验证目标 gzip tar 包体；
   可复用已扫描包体并导入 pnpm store，同时准备可确认的旧版本恢复来源。准备失败不会先卸载旧插件。
   包体缓存不等于所有传递依赖已经下载完毕；真正安装仍可能联网、下载依赖或进行构建。
   NPM 安全检查和实际准备共用来源绑定的下载策略：元数据与初始包体 URL 必须属于所选 HTTPS registry。
   仅 npmmirror 包体可从 `https://registry.npmmirror.com` 单次跳转到固定的 `https://cdn.npmmirror.com`；
   元数据、npmjs、其它目标及后续跳转均拒绝，不向 CDN 转发认证头，跳转与读取共用请求超时和大小预算。
   下载失败会明确说明元数据或包体取数失败，完整性、包名版本、归档结构和已确认报告指纹仍须重新核验。
   PAX `size` 仅在规范整数值与紧邻普通文件头大小完全一致时作为冗余元数据接受，始终按原始头划定边界；
   改变大小、重复 / 全局大小、跨元数据传播、链接或不安全路径仍拒绝。
2. **身份与互斥**：再次核对实例配置、实际运行的 dsh 入口、进程与 profile。
   canonical DSH_HOME / profile 租约阻止并发启动、接管或运行时升级，但不会停止当前运行的实例。
   离线共享空间还检查同目标 profile 的外部 dsh；其它独立 profile 不会因此被全局封锁。
3. **官方操作与校验**：运行中安装使用官方 `installBundle`，升级使用 `updateBundle`，
   由 dsh 处理目标插件的卸载、加载与恢复，普通升级保留原启用态。
   来源安装先避免自动启用新 bundle，核对实际结果后再应用用户选择；已停止的实例沿用受控离线包操作。
4. **实际生效结果**：`applied` 表示 dsh 已确认生效；`restart-required` 才提示用户选择何时重启，
   不预先要求停机，也不自动关闭或重启实例；`overridden` 表示配置被更高优先级设置覆盖。
   离线操作只保存磁盘状态，下次启动加载。运行中升级失败的恢复由官方服务负责，不叠加盲目文件回滚。

正常运行中的安装与升级**无需勾选停止实例**。缺少官方运行中接口、外部接管 / 自定义入口无法证明真实 profile，
或运行身份在准备期间变化时，Hub 明确拒绝当前操作，不将其转换为自动停机或运行中离线覆盖。
由 Hub 启动的 `dush` / `duush` 若已明确注入 dsh 绝对入口并就绪，可按实际子进程证据使用官方插件管理；
仅配置启动器名称或记录版本不作为放行依据。

操作面板显示主进程的真实阶段，不推算百分比。安装可放到后台，切换页面不会重新提交操作；
只有准备区可请求取消，取消会等待当前工作结束，不能把「已发出取消」当成「取消完成」。
进入官方切换后不再接受取消。若官方包操作没有可信完成回执，状态为错误 / 结果待确认，而不是成功或已取消。
收到完整完成回执后，仅只读状态刷新失败会单独提示刷新，不重发写请求或误报为未知写入者。
插件列表只展示进行中的操作；失败记录不在列表重复堆积，仍保留在操作反馈与历史回执中。
重载窗口或重启后，尚未获得反馈的失败会提示一次；已反馈的操作按操作标识去重，不重新堆入列表。
插件行的鼠标悬停背景仅覆盖标题区，不改变展开详情的背景。

### 结果待确认时的人工恢复

离线包命令或运行中官方写请求发出前，会在实际 profile 目录写入固定标记 `.dsh-hub-plugin-quarantine.json`。
只有可信完成回执才能自动解除；控制器被 SIGKILL、退出却无有效回执、操作启动后异常抛出，
或取消超期未确认结束时会保留隔离，**重启 Hub 也不能解除该 profile 的写入与启动阻止**。
单看控制器 PID 已不存在，不能证明 pnpm、修复进程或其它后代已经停止。

人工恢复必须按以下顺序完成，不能只删除标记后直接重试：

1. 退出 Hub，确认实际 DSH_HOME / profile，检查该 profile 的包写入者及其全部后代；
   确认 pnpm / npm / 修复命令与残余实例进程都已停止，不再有未结束的写入。
2. 核对该 profile 的 `package.json`、`pnpm-lock.yaml`、`node_modules` 中实际包名与版本，
   以及 bundles 的加载顺序 / 启用态和 Hub 保存的版本锁；必要时先人工修复到一致、可确认的状态。
3. 仅在上述条件成立后，显式移除**该实际 profile** 中的 `.dsh-hub-plugin-quarantine.json`，再重新打开 Hub。
   不要删除其它 profile、包管理器锁文件或操作 nonce claims 来假装完成。
4. 重新读取已装插件并核对结果；需要继续安装时重新确认目标，使用新的操作标识。
   原操作标识用于防止重复执行，不是恢复按钮。

Windows 进程树停止的相关边界目前由单元测试模拟覆盖，尚未完成真实 Windows OS 验证。
运行中生命周期见 [ADR-0025](docs/adr/0025-live-plugin-management-without-instance-stop.md)，
仍保留的版本策略、准备与未知结果隔离见 [ADR-0023](docs/adr/0023-plugin-update-lifecycle.md)。

## 本地运行时安装

- Hub 自有 dsh 安装、更新和版本查询使用随包的原生 pnpm，不携带 npm CLI，也不借用系统 npm。
  已有完整运行时入口保持不变；系统全局安装的 dsh 仍可启动、连接和检查新版本，但须用原安装器手动更新。
- 构建使用固定官方 wrapper 和平台二进制，校验来源、SRI 与目标架构；缓存每次重验，不执行发布包安装脚本。
  原生程序与 node-gyp 配套资源一起分发，Node 仅在需要执行脚本时使用，真实系统 Node 优先于应用兜底。
- 依赖脚本要求精确包版本确认。授权保存在当前运行时目录；同一精确依赖在重试或修复时可能再次执行，
  不会自动授权其它版本或全局安装，切换下载来源需重新批准。拒绝或无法确认完成时保留未完成标记，不把忽略脚本当成功。
- 不自动清理或重建旧 profile store。已知不兼容或无法确认的布局在包变更前阻止，需备份并用原安装器手动迁移。
- 移除 npm 解包链不是全 App 漏洞清零；原生编译仍可能需要 Python、编译器及受支持 ABI。
  选择与边界见 [ADR-0027](docs/adr/0027-native-pnpm-runtime-installer.md)。

## 技术栈

| 层       | 选型                                                                    |
| -------- | ----------------------------------------------------------------------- |
| 桌面框架 | Electron 45 + electron-vite 6 + Vite 8                                  |
| UI       | React 19 + zustand + 手写 CSS（OKLch 明暗双主题）                       |
| 语言     | TypeScript 5.9（strict + `noUncheckedIndexedAccess`）                   |
| 校验     | zod 4.6.7（唯一新增运行时依赖）                                         |
| 测试     | Vitest 5（单测）· Playwright `_electron`（E2E）· 契约测试（对真实网关） |
| 工具链   | ESLint 10 flat + Prettier 3 · pnpm 12 · Node 22                         |

> TypeScript 7 暂缓：typescript-eslint 8 的 peer 上限为 `<6.1.0`；版本线与升级依据见 `AGENTS.md` 与 ADR-0022。

React 构建插件使用 `@vitejs/plugin-react` 6，沿用 `react()` 默认配置，不启用 React Compiler；升级取舍见 [ADR-0022](docs/adr/0022-vite8-react19-upgrade.md)。

## 架构

```
src/
├─ shared/          框架无关核心（node + web 双工程共享，不 import electron）
│  ├─ endpoint.ts   URL 解析/归一化（协议优先、host:port 消歧、IPv6、回环检测）
│  ├─ contracts.ts  实例模型（zod 判别联合）+ IPC 通道常量 + IpcResult 信封 + 版本迁移
│  ├─ settings.ts   非敏感偏好（语言/主题/托盘/自启/通知）
│  ├─ i18n/         扁平 key → {zh,en} 文案目录
│  └─ bridge.ts     preload 桥接面类型 + app 通道常量
├─ main/            主进程（唯一处理 electron 全局件的地方）
│  ├─ index.ts      窗口 / app://hub 协议 + CSP / 装配
│  ├─ ipc/register.ts  全部 ipcMain.handle 单点注册；入参 zod 校验 → 错误信封
│  ├─ registry/     实例注册表：原子写 + 备份 + 自愈 + 迁移
│  ├─ transport/    local spawn / ssh 隧道 / http 直连
│  ├─ auth/         网关客户端 + 认证状态机 + 会话恢复 + 静默登录
│  ├─ webview/      分区 Cookie 注入、请求拦截、视图计划
│  ├─ vault/        凭据保险库（钥匙串，显式 opt-in）
│  ├─ audit/        审计日志（白名单投影）
│  └─ shell/        托盘 / 原生设置 / 通知 的可注入实现
├─ preload/         contextBridge 白名单，只暴露 dshHub.*
└─ renderer/        React 壳 + 视图 · zustand store · i18n 护栏
tests/e2e/          Playwright _electron
tests/upgrade/      升级路径与发布元数据护栏
scripts/release/    发布演练与校验和
design/             UI 视觉基线（HTML 原型）+ 品牌 token
```

**核心设计约定**（详见 `AGENTS.md`）：

- **IPC 信封**：所有通道返回 `{ok:true,value} | {ok:false,code,message}`，错误码稳定，
  渲染层按码表映射文案；新增通道走固定四步（contracts → register → bridge/preload → 测试）
- **框架无关核心**：shared / registry / transport / auth / vault / audit 不 import electron
- **实例模型**：`transport: local|ssh|http` × `authMode: auto|none|gateway`，
  transport 创建后不可变更

## 快速开始

前置：Node 22+、pnpm 12。

```bash
pnpm install
pnpm bundle:pnpm    # 校验并准备当前 host 的原生安装器
pnpm dev            # 启动 dev server + Electron 窗口
```

受限 / 沙箱环境下 install 需要附加参数（pnpm store 与 electron 缓存落到可写目录）：

```bash
pnpm install --store-dir=/tmp/pnpm-store --cache-dir=/tmp/pnpm-cache
ELECTRON_CACHE=/tmp/electron-cache node node_modules/electron/install.js  # postinstall 偶发跳过时
```

原生安装器从固定官方 HTTPS 源准备，仓库内下载缓存仍按固定 SRI 校验。
若构建环境设置 HTTP(S) 代理，需在启动 Node 前显式设置 `NODE_USE_ENV_PROXY=1`，
并使用 Node 22.21+、24.5+ 或更新的受支持版本；不能关闭 TLS 校验绕过代理或证书问题。

## 常用命令

| 命令                 | 说明                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------- |
| `pnpm dev`           | dev server + Electron 窗口                                                                            |
| `pnpm typecheck`     | node + web + e2e 三工程类型检查                                                                       |
| `pnpm lint`          | ESLint（flat config）                                                                                 |
| `pnpm format:check`  | Prettier 格式检查                                                                                     |
| `pnpm test`          | 单测（vitest）                                                                                        |
| `pnpm build`         | 三端产物（E2E 前置）                                                                                  |
| `pnpm test:e2e`      | Playwright `_electron`                                                                                |
| `pnpm test:contract` | 对本地 dsh-auth-gateway 源码运行认证契约测试；需设置 `DSH_AUTH_GATEWAY_SRC=/path/to/dsh-auth-gateway` |

**测试说明**：E2E 用例使用 `DSH_HUB_DATA_DIR` 指向的隔离临时目录，实例与凭据均为测试环境构造的数据。每轮运行保存 JSON 结果与压缩的 Perfetto 步骤时间线，Linux / Windows CI 无论成功失败都会上传耗时报告；失败另收集 Playwright 错误上下文、trace、界面截图与审计日志。凭据保险库文件（`vault/credentials.json`）即使内容是密文也不上传。若未来某条测试必须预置保险库数据，必须使用测试环境构造的 mock 数据并在此处记录其构造方式。

修改后至少执行相关测试；提交前运行 `CI=true pnpm typecheck`、`CI=true pnpm lint`、
`CI=true pnpm format:check`、`CI=true pnpm test` 和一次 `CI=true pnpm test:e2e`。
认证协议变更还需运行 `pnpm test:contract`。本机 E2E 可设置 `DSH_HUB_E2E_HIDDEN=1`，
使用仓库内隔离数据且不抢占桌面焦点；不能用真实用户数据目录验证更新或恢复流程。

查看耗时可读取 `test-results/e2e-results.json`；`test-results/e2e-timeline.json.gz` 可在 Perfetto 或 Chrome tracing 中查看每条测试的钩子、fixture 和操作步骤。失败详情会立即打印，不必等整套跑完。比较串行基线时使用 `DSH_HUB_E2E_WORKERS=1`，不要把不同平台或并发度的结果当作同环境提速。

实例管理布局按桌面窗口范围和断点测试，不包含不可达的手机尺寸；完整行为流程、权限矩阵和提示输入另行覆盖，避免语言、主题、宽度组合重复所有操作。测试分层与受控中间态的约束见 [ADR-0026](docs/adr/0026-e2e-behavior-layout-and-timing.md)。

发布相关命令分为“本地打包与验证”和“公开 Release”两类。公开 Release 支持三种分发模式，由发布说明的「分发方式」小节声明：`source-only`（只发布源码、tag 和 Release Note）、`windows-unsigned`（额外附带未签名 Windows 安装包 `DSH-Hub-Setup-<版本>.exe` 与 `SHA256SUMS.txt`）与 `windows-macos-unsigned`（再附带未签名、未公证的 macOS arm64 zip `DSH-Hub-<版本>-arm64-mac.zip`）。任何模式都不上传 `.dmg`/`.app`、自动更新元数据（`latest-*.yml`）或差分中间产物（`.blockmap`）；`scripts/release/lib.mjs` 做形态白名单校验。未签名 Windows 安装包首次运行会触发 SmartScreen「未知发布者」提示，未签名 macOS 包首次打开会被 Gatekeeper 拦截。

本地打包命令仍保留；macOS arm64 zip 在 `windows-macos-unsigned` 模式下作为发布资产，`.app` 与 dmg 只用于开发、本机验证和受控测试：

```bash
pnpm dist:mac:zip      # macOS arm64 zip（windows-macos-unsigned 发布资产）
pnpm dist:mac          # 仅生成未封装的 macOS .app，本地验证用
pnpm dist:win          # Windows NSIS，需在 Windows 上执行
pnpm dist:win:local    # Windows NSIS（x64），mac 交叉构建出测试包
pnpm electron:prepare  # 按需下载 Electron 二进制（dist* 已内置，无需手动执行）
pnpm release:checksums # 生成 SHA256SUMS.txt（windows-unsigned / windows-macos-unsigned 发布随资产上传）
pnpm release:check     # 发布演练：校验发布说明与分发模式、资产清单自洽
pnpm release:publish   # 半自动发布：推 tag → Draft → 资产核验；加 -- --publish 才正式发布
```

Electron 44 起二进制按需下载：`pnpm install` 之后 `node_modules/electron/dist` 可能不存在，而打包配置的 `electronDist` 指向它，因此 `dist`、`dist:mac`、`dist:mac:zip`、`dist:win` 都会先执行 `pnpm electron:prepare`（已存在则立即跳过）。`dist:win:local` 在 mac 上交叉构建 Windows 包：`-c.electronDist=` 置空后 electron-builder 改为自行下载 win 版 Electron zip（缓存在 `~/Library/Caches/electron`，复用构建），不使用本机 dist；`dist:win` 在 mac 上直接执行会把 mac 版 Electron 打进 Windows 包，不要这样用。

发布主路径是 GitHub Actions 的 `Release` workflow（只接受 `windows-macos-unsigned` 发布说明）：Actions 页面手动触发并输入版本，workflow 校验版本与发布说明、确认该提交 CI 已成功，再在 `macos-15`（arm64）与 `windows-latest` 上分别构建 macOS zip 与 Windows 安装包，汇总生成校验清单、推 tag 并停在 Draft，人工确认资产后 Publish；本地 `pnpm release:publish` 为断网或 workflow 故障时的兜底。兜底前运行 `CI=true pnpm release:check -- --pre`，确认发布说明的分发模式与资产清单自洽；演练按声明的模式（`source-only`、`windows-unsigned` 或 `windows-macos-unsigned`）输出对应的收口步骤。详见 [`docs/release-policy.md`](docs/release-policy.md)。macOS 当前只发布未签名、未公证的 arm64 zip；签名与公证的后续门槛见该文档。

> 无 TTY 环境跑 `pnpm <script>` 需带 `CI=true`（依赖检查在无 TTY 时会中止）。

## 数据目录

- 运行时数据：`<userData>/`（可用环境变量 `DSH_HUB_DATA_DIR` 覆盖）；
  实例注册表在 `<userData>/registry/instances.json`
- 主进程日志：`<userData>/logs/main.log`（按日轮转为 `main.log.<YYYY-MM-DD>`，归档保留 90 天；
  仅主进程 console 输出，落盘前脱敏，不含凭据）
- 插件策略：`<userData>/plugin-state/<instanceId>.json`，保存检查快照、发布时间、启用顺序与实例级版本锁
- 插件操作：`<userData>/plugin-operations/<instanceId>.json` 保留最近 20 条阶段回执；
  `plugin-operations/claims/<operationId>.json` 独立保留操作标识的实例 / 意图指纹，防止旧操作再次执行，
  不随最近 20 条回执淘汰；指纹为 hash，不保存原始来源 URL 或凭据
- 插件准备包体：`<userData>/plugin-artifacts/prepared-*/package.tgz`，由主进程创建自有临时目录；
  可信操作完成后核验所有权再清理，结果未知或应用异常退出可能保留，需要核验后处理。
  pnpm 自身的 store 由其配置决定，不随这些临时文件一并删除
- 托管包操作隔离标记：实际 `<DSH_HOME>/profiles/<profile>/.dsh-hub-plugin-quarantine.json`；
  公共空间可位于用户的 `~/.dsh` 下，不一定在 Hub 的 `<userData>` 中
- 仓库内 `hub-data/` 为本地运行 / E2E 数据（已 gitignore；E2E 自动隔离到 `hub-data/e2e*`）

## 安全与凭据纪律

- 注册表 / 审计 / 日志 / 文档**绝不落**密码、OTP、Cookie、私钥；
  密码与 OTP 只经 IPC 参数瞬时传递并驻留内存
- 保险库写入：网关密码与登录会话默认不保存，用户显式勾选「记住密码 / 记住会话」后才写入系统钥匙串；代理密码与外部访问 token 不经该勾选、始终只存保险库；降级模式（钥匙串不可用）绝不把凭据写盘
- 审计记录由白名单投影构造（禁止对象展开），从结构上杜绝凭据泄漏
- SSH 主机密钥 TOFU：首次确认指纹才放行，**指纹变更一律拒绝**，
  恢复只能显式遗忘该主机指纹
- 静默登录使用保险库已存密码时，密码不跨进程传递：主进程自取，渲染层无读回通道

### 为什么更新后 macOS 会要求输入「Chrome 登录钥匙串」密码？

更新 DSH Hub 后第一次读取或保存已记住的凭据时，macOS 可能弹出系统钥匙串授权框，要求输入登录钥匙串密码。
弹窗里的 `... Safe Storage` 是 Electron/Chromium `safeStorage` 使用的钥匙串项（DSH Hub 使用的是
`dsh-hub-desktop Safe Storage`；Chrome 等 Chromium 应用使用同类机制，但 DSH Hub 不读取 Chrome 浏览器的数据）。
它要的是 **macOS 登录钥匙串密码**，不是 dsh 网关密码，输入的密码也不会经过 DSH Hub。

原因：

- 凭据保险库用 Electron `safeStorage` 加密已记住的网关密码与登录会话，`safeStorage` 的密钥保存在 macOS 登录钥匙串里。
- 当前 macOS 包没有 Apple Developer ID 签名，只有 ad-hoc 签名。macOS 的钥匙串访问控制按签名标识授权，
  ad-hoc 签名的 partition 绑定每次构建都会变化的 cdhash；更新后新版本和旧授权对不上，系统就会再次询问。
- 「始终允许」只对当前版本的 cdhash 生效，下次更新仍会再问一次。要彻底消除弹窗，只能改用 Apple Developer ID
  签名（稳定 teamid），或不记住凭据。

DSH Hub 默认不记住网关密码和登录态，启动时也不探测 `safeStorage`：不勾选「记住密码 / 记住登录态」时，
不会因网关凭据而访问钥匙串；只有显式勾选并实际读写凭据后才会请求授权（见 [ADR-0032](docs/adr/0032-vault-default-off-and-lazy-safe-storage.md)）。
需认证的代理密码与外部访问 token 始终只存保险库，使用时同样可能触发该授权。
不想保留已存凭据，可在实例详情或设置里点「清除已记住的凭据」。

## 文档

- 发布策略（入库）：[`docs/release-policy.md`](docs/release-policy.md)
- 架构决策索引：[`docs/adr/README.md`](docs/adr/README.md)，运行中插件生命周期见 [ADR-0025](docs/adr/0025-live-plugin-management-without-instance-stop.md)
- 历史存档：第一个 demo 阶段的设计 / 需求 / 实现计划 / UI demo / 设计 token 等文档已归档至
  [`docs/archive/`](docs/archive/)（不再作为实现依据，仅供回溯）
- 任务追踪类文档（开发任务清单、评审报告、交付清单、打包 / 发布演练 / 安全走查报告等）
  为**本地文档**，按里程碑放 `docs/local/ms-<N>/`（当前 `ms-1`），不进 git
  （一次性任务追踪，见 `.gitignore`）
- 仓库级开发守则：`AGENTS.md`
