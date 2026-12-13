# 0030. 隔离运行时发布年龄状态与构建授权

- 状态：已采纳

## 背景

按 [0027](./0027-native-pnpm-runtime-installer.md)，Hub 为每个托管运行时维护独立 workspace，并严格校验其中的构建授权。
原生 pnpm 12.26.0 默认按 24 小时发布年龄筛选依赖。非严格模式找不到符合年龄的候选时，可以选择较新的版本，
但会尝试把它写进 `minimumReleaseAgeExclude`。pnpm 无法就地编辑 Hub 生成的多行 JSON 形式的 workspace，
导致安装失败（[#79](https://github.com/xbzbing/dsh-hub-desktop/issues/79)）。这不依赖 Windows 特有的路径或 shim。

## 决策

- 保持 pnpm 的发布年龄筛选、严格模式配置和锁文件复验。主 workspace 仍由 Hub 管理，通过 pnpm 的 `include`
  只将 `minimumReleaseAgeExclude` 委派给同一运行时目录内按有效 registry 路由指纹命名的独立 YAML。
  `add` 可记录必要的版本例外，随后重试及 `rebuild` 读取同一份状态；其它设置不能通过该文件声明。
- 只在实际安装或重试时迁移旧的两键 JSON：先准备并验证委派文件，再原子替换主 workspace。已完整安装的运行时不重写。
  委派文件必须为大小受限、无符号链接及硬链接的普通文件；内容由 pnpm 解析和限制键的归属，不自行实现 YAML 解析器。
- 保持精确 dsh 版本、固定 registry 路由、严格构建脚本审批及其来源绑定。主 workspace 的授权摘要不因新增 `include` 改变；
  委派文件不提供构建授权。查询、系统 npm、插件操作与 [0022](./0022-vite8-react19-upgrade.md) 的仓库依赖策略不变。

## 被否决的备选

- **将发布年龄设为 0**：会让第三方传递依赖也绕过年龄筛选；只改 `add`，`rebuild` 仍可能因新包年龄不足拒绝同一份锁文件。
- **只豁免 dsh 本体或同批第一方版本**：未覆盖的新依赖仍可能触发写回或使安装失败。
- **共享同一块式 YAML**：Hub 与 pnpm 会写同一文件，必须同时维护两套配置的数据结构；只改格式或只放宽读取都不够。

## 后果与验证

- 不同 registry 路由不共享年龄例外；旧锁文件若不能经新源验证，保留 pnpm 的拒绝结果，不自动删除旧锁或关闭验证。
  与 [0027](./0027-native-pnpm-runtime-installer.md) 一样，不把本机同一用户下可任意改文件的进程当作安全边界。
- 单测验证委派约束、旧格式迁移及审批边界；原生 pnpm E2E 覆盖从旧运行时升级、拒绝和重试、批准构建以及安装后复用，
  并验证若有符合年龄的传递依赖候选，仍选成熟版本，不记录额外豁免。

## 官方依据

- [pnpm 发布年龄配置与传递依赖范围](https://pnpm.io/settings/dependency-resolution#minimumreleaseage)
- [pnpm 配置委派与写入归属](https://pnpm.io/config-includes#writes)
- [pnpm 12.26.0 委派写入实现](https://raw.githubusercontent.com/pnpm/pnpm/v12.26.0/pnpm/crates/workspace-manifest-writer/src/routing.rs)
