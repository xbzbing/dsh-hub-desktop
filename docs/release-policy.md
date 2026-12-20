# 发布策略

## 当前策略

公开 Release 的分发模式由发布说明的「分发方式」小节显式声明，`scripts/release/lib.mjs` 的 `DISTRIBUTION_MODES` 校验：

- `source-only`：只有 Git tag、Release Note 和 GitHub 自动生成的 `Source code (zip)` / `Source code (tar.gz)`。
- `windows-unsigned`：在 `source-only` 基础上，附带构建的 **未签名** Windows NSIS 安装包（`DSH-Hub-Setup-<版本>.exe`）与其校验清单 `SHA256SUMS.txt`。
- `windows-macos-unsigned`：在 `windows-unsigned` 基础上，再附带 **未签名、未公证** 的 macOS arm64 zip（`DSH-Hub-<版本>-arm64-mac.zip`）；只提供 arm64，不提供 dmg、app 或 Intel 版本。

任何模式都**不上传**自动更新元数据（`latest-*.yml`）、差分中间产物（`.blockmap`）以及 `.dmg` / `.app`；`windows-macos-unsigned` 只允许 Windows 安装包、macOS arm64 zip 与统一的 `SHA256SUMS.txt`。`scripts/release/lib.mjs` 做形态白名单校验，发布说明声明越界资产会被 `pnpm test` 与 `pnpm release:check` 拒绝。

发布主路径是 GitHub Actions 的 `Release` workflow（只接受 `windows-macos-unsigned` 发布说明）：在 Actions 页面手动触发并输入版本，workflow 校验该提交的 CI 已成功、跑门禁，在 `macos-15`（arm64）上构建 macOS zip、在 `windows-latest` 上构建 Windows 安装包，汇总到 `dist/upload/` 后生成覆盖全部产物的 `SHA256SUMS.txt`，然后推 tag、建 Draft 并做资产白名单核验；Draft 通过后由人在 Release 页面点 Publish。workflow 不自动发布，也不上传白名单之外的资产（决策依据见 `docs/adr/0031-unsigned-macos-arm64-release.md`）。本地 `pnpm release:publish` 保留为断网或 workflow 故障时的兜底路径；`source-only` 与 `windows-unsigned` 模式仍可用于本地兜底。

关于未签名 Windows 安装包：产物未经代码签名，Windows 首次运行会触发 SmartScreen「未知发布者」提示（点「更多信息 → 仍要运行」可继续）。发布说明必须明示这一点并提供 `SHA256SUMS.txt` 供手工校验完整性。

关于未签名 macOS arm64 zip：产物未经 Apple Developer ID 签名与公证，首次打开会被 Gatekeeper 拦截，需在「系统设置 → 隐私与安全性」中允许打开，或自行重新签名。发布说明必须明示这一点并提供 `SHA256SUMS.txt`；不提供自动更新元数据。

## 本地构建

以下命令供开发、本机验证、受控测试与兜底发布使用：

```bash
pnpm dist
pnpm dist:mac
pnpm dist:mac:zip
pnpm dist:win
pnpm dist:win:local   # mac 上交叉构建 Windows 包
```

所有命令带 `--publish never`。`pnpm dist:mac` 默认只生成未封装的 `.app` 目录；需要发布资产时使用 `pnpm dist:mac:zip`。发布 workflow 在 `macos-15`（arm64）上直接执行 `pnpm dist:mac:zip`，在 `windows-latest` 上直接执行 `pnpm dist:win`；`dist:win:local` 只用于无法使用 workflow 时在本机交叉构建。

## 发布流程

1. 把版本号与发布说明提交到 `main`，等待该提交的 CI 变绿。
2. 在 Actions 页面选择 **Release** → **Run workflow**，输入与 `package.json` 一致的版本号（如 `0.2.6`）。
3. workflow 依次：校验版本/说明/CI → lint、typecheck、单测 → macOS arm64 与 Windows 构建 → 汇总资产并生成校验清单 → 推 tag → 建 Draft → 资产白名单核验，停在 Draft。
4. 在 Release 页面确认 Draft 只含 `DSH-Hub-Setup-<版本>.exe`、`DSH-Hub-<版本>-arm64-mac.zip` 与 `SHA256SUMS.txt`，点 **Publish release**（网页发布会自动迁移 Latest 徽标）。

兜底路径（断网或 workflow 不可用时）：

```bash
CI=true pnpm release:check -- --pre
pnpm dist:win:local
pnpm dist:mac:zip
mkdir -p dist/upload
cp dist/DSH-Hub-Setup-<版本>.exe dist/upload/
cp dist/DSH-Hub-<版本>-arm64-mac.zip dist/upload/
node scripts/release/checksums.mjs dist/upload
pnpm release:publish                   # 幂等：停在 Draft 并完成资产白名单核验
pnpm release:publish -- --publish      # PATCH draft=false make_latest=true 并复核 Latest
```

以上示例对应 `windows-macos-unsigned`；若发布说明声明 `windows-unsigned`，只构建并拷贝 Windows 安装包与 `SHA256SUMS.txt`，不要生成或拷贝 macOS zip。

或在网页点 **Publish release**（自动迁移 "Latest" 徽标）。手动走 API 时必须带 `make_latest="true"`，否则徽标会留在更早的版本上。逐步命令、人工兜底命令与失败恢复见 `docs/release-runbook.md`。

## macOS 签名与公证的后续门槛

当前只发布未签名、未公证的 macOS arm64 zip。若日后提供签名/公证版本，须经独立变更重新评估本策略，并满足：

1. 有效的 Apple Developer Program 成员资格。
2. Developer ID Application 证书及私钥仅安装在受控构建机或安全注入 CI Secret。
3. Apple notarization 凭据或 API key 仅存于系统钥匙串或 CI Secret，绝不进入仓库、日志或 Release Note。
4. 已完成 notarization 和 staple。
5. 已验证签名、公证和可执行性：

   ```bash
   codesign --verify --deep --strict --verbose=2 <App>.app
   spctl --assess --type execute --verbose=4 <App>.app
   xcrun stapler validate <App>.app
   ```

6. 已在干净 macOS 机器完成下载、安装与启动验证。
7. 已明确支持的架构，并对每种分发包完成测试。
8. 安装包、`latest-*.yml` 和校验和通过字节一致性验证。

在此之前不得预置 GitHub publish provider，也不得把 `latest-*.yml` 或 `.blockmap` 上传到 Release。

## Windows 代码签名（可选升级）

当前 Windows 安装包未签名，仅以 `SHA256SUMS.txt` 提供完整性校验。日后取得 OV/EV 代码签名证书后，可对安装包做 Authenticode 签名并通过 SmartScreen 验证，再将发布说明的 Windows 安装包替换为签名版本。
