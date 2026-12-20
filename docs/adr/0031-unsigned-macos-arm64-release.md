# 0031. 未签名 macOS arm64 zip 纳入公开 Release

- 状态：已采纳
- 日期：2026-12-20
- 取代关系：取代 [0004](./0004-release-windows-unsigned.md) 中「仅 source-only / windows-unsigned」与「任何模式都禁止 mac 二进制」的决策，以及 [0020](./0020-github-actions-release.md) 中只在 Windows runner 构建的决策；发布仍由 Actions 手动触发并停在 Draft。

## 背景

v0.2.5 及之前只公开 Windows 未签名安装包，macOS 用户需要自行从源码构建。macOS 签名与公证依赖 Apple Developer Program、证书和 notarization 凭据，短期不具备；而 Apple Silicon 本机与 GitHub Actions 的 `macos-15`（arm64）runner 已能稳定构建 zip。

## 决策

1. 新增分发模式 `windows-macos-unsigned`：在 `windows-unsigned` 的资产基础上，附带未签名、未公证的 macOS arm64 zip（`DSH-Hub-<版本>-arm64-mac.zip`）与统一的 `SHA256SUMS.txt`。
2. `.github/workflows/release.yml` 增加 `macos-15`（arm64）构建 job，上传 macOS artifact；Windows 仍在 `windows-latest` 构建。draft job 汇总 Windows 安装包与下载的 macOS artifact 到 `dist/upload/`、生成校验清单并调用 `scripts/release/publish.mjs`；Release workflow 只接受 `windows-macos-unsigned`，仍只手动触发、停在 Draft。
3. 资产白名单：`windows-macos-unsigned` 只接受 Windows 安装包、`DSH-Hub-<版本>-arm64-mac.zip` 与 `SHA256SUMS.txt`；`.dmg`、`.app`、`latest-*.yml`、`.blockmap` 继续禁止。macOS 只提供 arm64 zip，不提供自动更新元数据，也不做代码签名或公证。
4. 发布说明必须明确 Windows 与 macOS 均未签名，并给出 Gatekeeper / SmartScreen 提示与 `SHA256SUMS.txt` 校验方法。
5. 本地打包脚本保持 `--publish never`；`electron-builder.yml` 不配置 GitHub publish provider。

## 被否决的备选

- **只发布 Windows，继续等待 Apple 签名与公证**：无法满足当前 macOS arm64 分发需求。
- **同时发布 dmg/app 或自动更新元数据**：扩大未签名二进制与自动更新链路的风险面；当前只提供 zip 手工下载。
- **在 macOS runner 交叉构建 Windows 或反之**：保留平台原生构建，减少工具链与二进制架构的不确定性。

## 后果

- macOS arm64 用户可直接下载 zip，但需在首次打开时通过「系统设置 → 隐私与安全性」允许，或自行重新签名；发布说明必须如实说明未签名、未公证。
- Release workflow 增加 macOS job，Draft 资产与校验清单包含 macOS arm64 zip；发布说明、白名单校验、演练与测试同步覆盖新分发模式。
- 签名与公证的后续门槛仍保留在 `docs/release-policy.md`；届时另行变更分发模式与校验策略。
