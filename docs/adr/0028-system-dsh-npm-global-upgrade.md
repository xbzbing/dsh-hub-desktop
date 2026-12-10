# 0028. 系统 dsh 的 npm 全局原位升级

- 状态：已采纳（限缩 0027 第 4 条，不改变其余条目）；npm 查找范围以「修订」节为准

## 背景

[0027](./0027-native-pnpm-runtime-installer.md) 第 4 条决定不再接管系统全局 dsh 更新：Hub 只保留启动、连接与检查，
升级交给原安装器。原因之一是 pnpm 直接改写 npm 全局 prefix 可能重新管理同目录里的其它应用，
而目录所有权无法由 dsh 单包证明。

实际使用中，系统 dsh 绝大多数是 npm 全局安装（例如 `~/.local/lib/node_modules/@deepseek-ai/dsh`）。
这类安装有明确的布局可以识别，且可以用**系统自带的 npm** 以 `npm install -g --prefix <prefix>` 原位升级，
不需要重新引入随包 npm，也不涉及 pnpm 的全局目录。

## 决策

1. 版本检查先探测系统 dsh 的安装方式：只认 npm 全局布局
   （POSIX `<prefix>/lib/node_modules/@deepseek-ai/dsh/...`，Windows `<prefix>/node_modules/@deepseek-ai/dsh/...`）。
   布局匹配且系统 npm 可用时返回 `systemInstall = npm-global` 与 `systemPrefix`，允许升级；
   布局匹配但找不到可用的系统 npm 时返回 `systemInstall = npm-global-no-npm` 与独立的
   `global-npm-missing` 原因（指向修 npm 或修登录 PATH，而不是暗示重装 dsh）；
   其余布局（pnpm 虚拟存储、Homebrew、本地依赖等）返回 `systemInstall = unmanaged`，保持
   `global-unmanaged` 提示，由原安装器处理。
2. 升级使用**系统 npm**（登录环境 PATH 中的 npm，以 node 直跑 `npm-cli.js`），执行
   `npm install -g --prefix <prefix> @deepseek-ai/dsh@<latest>`；不随包分发 npm，不写 Hub 自有运行时目录。
3. 升级前必须二次确认，对话框展示当前/目标版本与写入的 prefix；拒绝或超时不产生任何进度、不改动实例。
4. 升级期间先停止该实例、完成后按原配置重启；其它使用同一系统 dsh 的终端与实例不在 Hub 控制范围内，
   对话框必须说明它们会跟随变化。
5. Hub 自有 dsh 运行时与插件仍走原生 pnpm；本条只覆盖系统 dsh 的 npm 全局安装。

## 被否决的备选

- **完全不代管（维持 0027 第 4 条原样）**：npm 全局安装是明确可识别的布局，且系统 npm 是原安装器本身，
  手工升级的成本与出错概率都高于受控调用。
- **恢复随包 npm 专用于系统升级**：重新引入 0027 移除的 npm/tar 安装链，与统一原生 pnpm 冲突。
- **用 pnpm 改写 npm 全局 prefix**：会重建该目录的 `node_modules` 布局，可能影响同目录其它全局应用。
- **不确认直接升级**：升级会改写全局目录并影响其它进程，必须由用户显式确认。

## 后果与验证

- 系统 dsh 为 npm 全局安装时，版本面板显示升级入口与写入目标；非 npm 全局仍只提示手动升级。
- 系统 npm 不可用（PATH 与登录 PATH 都找不到）时按不可代管处理，不先给入口再失败。
- 失败原因经 npm 输出脱敏后透出到现有升级失败提示；安装后核对 dsh 入口存在才算成功。
- 单测覆盖布局判定、npm 解析、命令参数、拒绝确认、停止/安装/重启顺序；E2E 覆盖确认对话框与版本面板文案。

## 修订

- 系统 npm 的查找范围与实例启动同源。原第 2 条只写「登录环境 PATH」，实现只解析登录 PATH
  （`$SHELL -lc`），而 nvm、asdf 等工具链通常只在 `.zshrc`/`.bashrc` 里装配，非交互登录 shell
  读不到，于是出现在实例里能跑的 npm、版本面板却报 `global-npm-missing` 的矛盾。
  现改为：`inheritShellEnv` 开启且能解析到完整登录 shell 环境时用其 PATH，关闭、非 zsh/bash
  或解析失败时回退登录 PATH；两者与实例启动共用同一份解析器与合并规则，刷新环境缓存后同时生效。
  「后果与验证」中「登录 PATH」的表述按本节点理解：查找范围包含完整登录 shell 环境。
- 版本管理器（nvm 等）下 `systemPrefix` 就是该 node 版本的 prefix（如
  `~/.nvm/versions/node/vX.Y.Z`），升级只影响这份全局包；确认对话框已展示写入目标。
- 首次查找会付一次登录 shell 解析（进程内缓存，超时 8s），与实例启动共用这次解析。
