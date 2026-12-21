# DSH Hub Desktop

[中文](README.md)

![dsh-hub-desktop](design/banner/dsh-hub-desktop-banner-en.png)

> A personal side project. Mainly solves the problem of constantly switching between documentation pages and `dsh` pages when working on remote development machines.
> My `OpenCode-go` and `mimo-code-plan` were both about to expire, so I designed a prototype with OpenDesign and implemented it using `dsh` — and `DSH Hub` was born.
> Total `dsh` usage: 395 rounds, 7,784 steps, 1,528M tokens.

A personal Electron desktop tool for managing multiple **dsh** (DeepSeek Harness) instances — local processes, SSH tunnels, and remote HTTP connections, all in one place. Authentication integrates with the dsh-auth-gateway protocol (password + TOTP + HttpOnly Cookie injection), with a credential vault for silent login using saved passwords.

Since I don't have an Apple Developer Account, I can't distribute a signed app. You'll need to `clone` the repo and build with `pnpm dist:mac`.

## Distribution & privacy

The Windows installer is currently **unsigned**, so Windows shows a SmartScreen "unknown publisher" prompt on first run (choose "More info → Run anyway"); verify integrity with the `SHA256SUMS.txt` attached to the Release. No official macOS binary is provided; build from source.

Privacy policy: [PRIVACY.md](PRIVACY.md) — this app collects no personal data, contains no telemetry, and only connects to endpoints you configure.

## Features

- **Unified Instance Management**: Local registry with atomic writes, rolling backups, corruption recovery, and schema migration. Wizard-based creation → startup → detail page for start/stop/edit/open/delete
- **Three Transport Types**: Unified status channel with transport-specific dispatch
  - `local`: Spawn local processes
  - `ssh`: Tunnels with exponential backoff watchdog for auto-reconnection
  - `http/https`: Remote direct connection
- **Local Instance Auto-Restart**: Toggle "Restart automatically after an unexpected exit" under "Instance management" in the detail page's Connection card; changes save immediately. Restarts back off 1s → 2s → 4s… (capped at 30s), reset after 60s of stable uptime, and stop with a diagnostic after 5 consecutive start failures. Manual stop, instance deletion, adopting an external process, or quitting the app cancels any pending restart
- **Integrated Authentication**: Gateway five-state detection (login page / OTP / onboarding / API 401 / no auth required). Auth panel with full state flow (password → 6-digit OTP / backup codes → lockout countdown). **Silent login with saved passwords** (after checking "Remember password", no re-entry needed on restart/session expiry — passwords never cross process boundaries)
- **WebView Integration**: Partitioned cookie injection (inject before loadURL), 302/401 request interception, session expiry signal-driven re-authentication
- **Find in Page**: Press ⌘/Ctrl+F (or Edit → Find) while a workspace is open to search from the top bar; live match count, previous/next navigation, and Esc to close and clear highlights. When the page handles the shortcut itself (e.g. a file preview or diff inside dsh), the page takes precedence; the Hub bar opens only when the page leaves it unhandled
- **Credential Vault**: Off by default; opt in per instance to save the password/session in the system keychain (safeStorage); instant clear on uncheck/forget; the keychain is only touched on the first actual credential read/write
- **Audit Log**: Whitelist projection, credentials never stored
- **SSH Security**: TOFU host fingerprint verification (trust on first use / reject on change), passwords passed via ephemeral memory channel
- **Plugin Management**: List installed plugins for the instance's environment in the detail page (icon / name / version / npm / GitHub / install source), with search by name or package name, install (can continue in background), check-for-update, and uninstall; plugins installed from a local path or GitHub keep their version from the install source and are not checked against npm. Update checks evaluate both the dsh main package and sub-package peers for compatibility, warning instead of upgrading when incompatible; plugins with host-side code prompt an instance restart after changes; metadata is localized to the UI language
- **Credential-access heuristics**: A sensitive path must be associated with a file-access path argument; help text and standalone redaction lists are not reads. The exfiltration warning still means sensitive access and network capability occur in the same file, not proven transmission. Dynamic paths, cross-file values and complex control flow are not guaranteed to be recognized; exhausted analysis budgets are reported as partial scans.
- **Tray / Notifications / Auto-start**: Configurable

|                                                   |                                                         |
| :-----------------------------------------------: | :-----------------------------------------------------: |
|   ![Light Theme](docs/images/home-overview.png)   |  ![Instance Detail](docs/images/instance-details.png)   |
|                _Instance Overview_                |          _Instance Detail · Plugin Management_          |
| ![Instance Detail](docs/images/instance-show.png) | ![Collapsed Sidebar](docs/images/sidebar-collapsed.png) |
|              _Instance Detail Page_               |             _Collapsed Sidebar · Icon Mode_             |

## Local Runtime Installation

- Hub-managed dsh installation, updates and version queries use the bundled native pnpm, without shipping or borrowing npm CLI.
  Existing complete runtime entries remain compatible. System-wide dsh can still be started, connected and checked for updates;
  update it manually with its original installer.
- Builds verify the pinned official wrapper, platform binary, SRI and CPU target. Cached archives are checked again;
  release-package install scripts are not executed. Native pnpm ships with its node-gyp payload.
- Dependency scripts require approval for exact package versions. Approval stays in the current runtime directory;
  repair or retry can execute the same approved version again. It does not authorize other versions or global installations.
  Changing registry sources requires approval again.
  A refusal or unknown completion keeps the incomplete marker; skipped scripts are not successful installation.
- Existing profile stores are never automatically purged, forced or rebuilt. Incompatible or unconfirmed layouts block package changes;
  back them up and migrate manually with the original installer.
- Removing the npm extraction chain is not an all-clear security audit. Native compilation may still require Python, a compiler and supported ABI.
  See [ADR-0027](docs/adr/0027-native-pnpm-runtime-installer.md).

## Tech Stack

| Layer             | Choice                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------- |
| Desktop Framework | Electron 45 + electron-vite 6 + Vite 8                                                 |
| UI                | React 19 + zustand + hand-written CSS (OKLch light/dark themes)                        |
| Language          | TypeScript 5.9 (strict + `noUncheckedIndexedAccess`)                                   |
| Validation        | zod 4.6.7 (sole runtime dependency)                                                    |
| Testing           | Vitest 5 (unit) · Playwright `_electron` (E2E) · Contract tests (against real gateway) |
| Toolchain         | ESLint 10 flat + Prettier 3 · pnpm 12 · Node 22                                        |

> TypeScript 7 is deferred: typescript-eslint 8 peers cap at `<6.1.0`. Version lines and upgrade rationale are tracked in `AGENTS.md` and ADR-0022.

The React build plugin uses `@vitejs/plugin-react` 6 with the default `react()` configuration. React Compiler remains disabled; see [ADR-0022](docs/adr/0022-vite8-react19-upgrade.md) for the upgrade rationale.

## Architecture

```
src/
├─ shared/          Framework-agnostic core (shared between node + web, never imports electron)
│  ├─ endpoint.ts   URL parsing/normalization (protocol-first, host:port disambiguation, IPv6, loopback detection)
│  ├─ contracts.ts  Instance model (zod discriminated unions) + IPC channel constants + IpcResult envelope + schema migration
│  ├─ settings.ts   Non-sensitive preferences (language/theme/tray/auto-start/notifications)
│  ├─ i18n/         Flat key → {zh,en} message catalog
│  └─ bridge.ts     Preload bridge interface types + app channel constants
├─ main/            Main process (single location for all electron globals)
│  ├─ index.ts      Window / app://hub protocol + CSP / assembly
│  ├─ ipc/register.ts  All ipcMain.handle registrations; input zod validation → error envelope
│  ├─ registry/     Instance registry: atomic write + backup + recovery + migration
│  ├─ transport/    Local spawn / SSH tunnel / HTTP direct connection
│  ├─ auth/         Gateway client + auth state machine + session restoration + silent login
│  ├─ webview/      Partitioned cookie injection, request interception, view planning
│  ├─ vault/        Credential vault (keychain, opt-in)
│  ├─ audit/        Audit log (whitelist projection)
│  └─ shell/        Tray / native settings / notifications (injectable implementation)
├─ preload/         contextBridge whitelist, only exposes dshHub.*
└─ renderer/        React shell + views · zustand store · i18n guardrails
tests/e2e/          Playwright _electron
tests/upgrade/      Upgrade path and release metadata guardrails
scripts/release/    Release rehearsal and checksums
design/             UI visual baseline (HTML prototype) + brand tokens
```

**Core Design Conventions** (see `AGENTS.md` for details):

- **IPC Envelope**: All channels return `{ok:true,value} | {ok:false,code,message}` with stable error codes; renderer maps codes to messages. New channels follow a fixed four-step process (contracts → register → bridge/preload → tests)
- **Framework-Agnostic Core**: shared / registry / transport / auth / vault / audit never import electron
- **Instance Model**: `transport: local|ssh|http` × `authMode: auto|none|gateway`; transport is immutable after creation

## Quick Start

Prerequisites: Node 22+, pnpm 12.

```bash
pnpm install
pnpm bundle:pnpm    # Verify and prepare the current host's native installer
pnpm dev            # Start dev server + Electron window
```

In restricted/sandboxed environments, install requires additional parameters (pnpm store and electron cache must target writable directories):

```bash
pnpm install --store-dir=/tmp/pnpm-store --cache-dir=/tmp/pnpm-cache
ELECTRON_CACHE=/tmp/electron-cache node node_modules/electron/install.js  # If postinstall is skipped
```

Native installer preparation uses pinned official HTTPS sources and rechecks cached archives against their SRI.
When HTTP(S) proxy variables are set, enable `NODE_USE_ENV_PROXY=1` before starting Node and use Node 22.21+,
24.5+ or a newer supported release. Do not disable TLS verification to work around proxy or certificate failures.

## Common Commands

| Command              | Description                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`           | Dev server + Electron window                                                                                         |
| `pnpm typecheck`     | Type check node + web + e2e projects                                                                                 |
| `pnpm lint`          | ESLint (flat config)                                                                                                 |
| `pnpm test`          | Unit tests (vitest)                                                                                                  |
| `pnpm build`         | Build all three targets (required before E2E)                                                                        |
| `pnpm test:e2e`      | Playwright `_electron` tests                                                                                         |
| `pnpm test:contract` | Auth contract tests against local dsh-auth-gateway source; requires `DSH_AUTH_GATEWAY_SRC=/path/to/dsh-auth-gateway` |

**Testing notes**: E2E cases use an isolated temp directory via `DSH_HUB_DATA_DIR`; instances and credentials are synthetic data constructed in the test environment. CI failure artifacts include only Playwright error contexts, traces, UI screenshots, and audit logs; the credential vault file (`vault/credentials.json`) is never uploaded, even though its contents are ciphertext. If a future test must pre-seed vault data, it must use mock data constructed in the test environment and document its construction here.

Release commands fall into two categories: "local packaging & verification" and "public Release." A public Release supports three distribution modes, declared in the release notes' "distribution" section: `source-only` (source code, tags, and Release Notes only), `windows-unsigned` (additionally ships an unsigned Windows installer `DSH-Hub-Setup-<version>.exe` plus `SHA256SUMS.txt`), and `windows-macos-unsigned` (also ships an unsigned, unnotarized macOS arm64 zip `DSH-Hub-<version>-arm64-mac.zip`). No mode uploads `.dmg`/`.app`, auto-update metadata (`latest-*.yml`), or diff intermediates (`.blockmap`); `scripts/release/lib.mjs` enforces an artifact-shape allowlist. The unsigned Windows installer triggers a SmartScreen "unknown publisher" prompt on first run, and the unsigned macOS package is blocked by Gatekeeper on first open.

Local packaging commands are retained; the macOS arm64 zip is a release asset in `windows-macos-unsigned` mode, while `.app` and dmg remain for development, local verification, and controlled testing:

```bash
pnpm dist:mac:zip      # macOS arm64 zip (windows-macos-unsigned release asset)
pnpm dist:mac          # Generate unsigned macOS .app, for local verification
pnpm dist:win          # Windows NSIS (on Windows)
pnpm release:checksums # Generate SHA256SUMS.txt (uploaded with the assets for windows-unsigned / windows-macos-unsigned)
pnpm release:check     # Release rehearsal; validates distribution mode and artifact list
pnpm release:publish   # Semi-automated release: tag → draft → asset verify; add -- --publish to release
```

The Release workflow (which accepts only `windows-macos-unsigned` release notes) runs on `macos-15` (arm64) and `windows-latest`, builds the macOS zip and Windows installer, aggregates the assets and checksum manifest, then pushes the tag and stops at a draft. Before a public release, run `CI=true pnpm release:check -- --pre` and confirm the release notes' distribution mode and artifact list are self-consistent. The rehearsal prints mode-specific closure steps (`source-only`, `windows-unsigned`, or `windows-macos-unsigned`); builds are performed by the Release workflow (or manually for the fallback), while pushing the tag, creating the draft, and uploading assets run through `pnpm release:publish` (stops at draft); confirm the assets, then Publish; see [`docs/release-policy.md`](docs/release-policy.md). macOS currently ships only an unsigned, unnotarized arm64 zip; later signing and notarization requirements remain in that document.

> In non-TTY environments, `pnpm <script>` requires `CI=true` (dependency checks abort without a TTY).

## Data Directory

- Runtime data: `<userData>/` (overridable via `DSH_HUB_DATA_DIR` environment variable);
  Instance registry at `<userData>/registry/instances.json`
- In-repo `hub-data/` is for local runs / E2E data (gitignored; E2E auto-isolates to `hub-data/e2e*`)

## Security & Credential Discipline

- Registry / audit / logs / documentation **never store** passwords, OTPs, cookies, or private keys;
  passwords and OTPs are only passed ephemerally via IPC parameters and reside in memory
- Vault writes: gateway passwords and sessions are **opt-in** via "Remember password" / "Remember session"; proxy passwords and external access tokens always live only in the vault; degraded mode (keychain unavailable) never persists credentials to disk
- Audit records are constructed via whitelist projection (object spread prohibited), structurally preventing credential leaks
- SSH host key TOFU: trust on first fingerprint confirmation, **reject on any fingerprint change**;
  recovery requires explicit forgetting of that host fingerprint
- When silent login uses a saved vault password, the password never crosses process boundaries: the main process retrieves it directly, with no read-back channel to the renderer

### Why does macOS ask for the "Chrome" login keychain password after an update?

After updating DSH Hub, the first time it reads or writes remembered credentials, macOS may show a system keychain
authorization dialog asking for the login keychain password. The `... Safe Storage` item in the dialog is the
Electron/Chromium `safeStorage` keychain item (DSH Hub uses `dsh-hub-desktop Safe Storage`; Chrome and other
Chromium-based apps use the same kind of safe-storage mechanism, but DSH Hub does not read Chrome browser data).
The dialog asks for the **macOS login keychain password**, not the dsh gateway password, and the password you type
never reaches DSH Hub.

Why:

- The credential vault encrypts remembered gateway passwords and sessions with Electron `safeStorage`; its key is
  stored in the macOS login keychain.
- The macOS build has no Apple Developer ID signature, only ad-hoc signing. macOS authorizes keychain access by
  signature identity; for an ad-hoc signature the partition is a cdhash that changes with every build. After an
  update the new build no longer matches the old grant, so macOS asks again.
- "Always Allow" only applies to the current cdhash; the next update asks again. Removing the prompt entirely
  requires Developer ID signing (a stable teamid) or not remembering credentials.

DSH Hub does not save gateway passwords or sessions by default and does not probe `safeStorage` at startup:
without "Remember password" / "Remember session" it does not access the keychain for gateway credentials; the
keychain is only requested after you explicitly opt in and a credential is actually read or written (see
[ADR-0032](docs/adr/0032-vault-default-off-and-lazy-safe-storage.md)). Proxy passwords and external access tokens
still live only in the vault and may trigger the same authorization when used. To remove previously saved
credentials, use "Clear remembered credentials" in instance details or settings.

## Documentation

- Release strategy (committed): [`docs/release-policy.md`](docs/release-policy.md)
- Archive: the first demo's design / requirements / implementation plan / UI demo / design tokens
  have been moved to [`docs/archive/`](docs/archive/) (no longer authoritative; kept for historical reference)
- Task tracking documents (dev task lists, review reports, delivery checklists, packaging/release rehearsals, security audit reports, etc.)
  are **local documents**, organized by milestone in `docs/local/ms-<N>/` (currently `ms-1`), excluded from git
  (one-time task tracking; see `.gitignore`)
- Repository-level development rules: `AGENTS.md`
