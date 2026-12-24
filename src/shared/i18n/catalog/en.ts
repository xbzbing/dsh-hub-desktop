/**
 * 英文文案表 —— 纯数据，不 import electron/React。
 *
 * 键集合必须与 zh.ts 完全一致；`satisfies` 让漏译（缺键）和多余键都成为编译错误。
 * 注释与分组同 zh.ts，成对阅读。
 */
import type { ZH_MESSAGES } from './zh'

export const EN_MESSAGES = {
  // —— 应用外壳 / 通用 ——
  'app.name': 'DSH Hub',
  'common.cancel': 'Cancel',
  'common.save': 'Save',
  'common.close': 'Close',
  'common.copy': 'Copy',
  'common.copied': 'Copied',
  'common.loading': 'Loading…',
  'common.backToOverview': 'Back to overview',
  'common.unknown': 'Unknown',
  // 说明图标的读屏名称；具体说明正文由气泡按上下文提供。
  'common.hint': 'Details',
  /** 列表连接符：中文用顿号、英文用逗号加空格（避免在代码里硬编码中日韩标点）。 */
  'common.listSeparator': ', ',
  // 分句连接：toast 明细由多个短句拼成时使用。
  'common.clauseSeparator': '; ',

  // —— 侧栏 / 导航 ——
  'nav.overview': 'Overview',
  'nav.backToWorkbench': 'Back to the workbench',
  'nav.brandTagline': 'Instance manager',
  'nav.searchPlaceholder': 'Search instances or addresses',
  'nav.searchLabel': 'Search instances',
  'nav.groupBy': 'Group list by',
  'nav.instanceList': 'Instance list',
  'nav.toDark': 'Switch to dark appearance',
  'nav.toLight': 'Switch to light appearance',
  'nav.groupMixed': 'Flat',
  'nav.groupByType': 'By transport',
  'nav.settings': 'Settings',
  'nav.newInstance': 'New instance',
  'nav.expandSidebar': 'Expand sidebar',
  'nav.collapseSidebar': 'Collapse sidebar',
  'nav.instanceCount': '{n} instances',

  // —— 应用菜单 / 页内查找 ——
  'menu.edit': 'Edit',
  'menu.find': 'Find',
  'find.placeholder': 'Find in page',
  'find.label': 'Find in page',
  'find.previous': 'Previous match',
  'find.next': 'Next match',
  'find.close': 'Close find',
  'find.noResults': 'No results',

  // —— 空态 ——
  'empty.title': 'No instances yet',
  'empty.body':
    'Add a local instance to get started, or connect to a dsh already running on a server via SSH or URL.',
  'empty.newFirst': 'Create your first instance',
  'empty.shortcut': 'Shortcut ⌘N',

  // —— 运行时状态 ——

  // —— 传输类型 ——
  'transport.local': 'Local',
  'transport.ssh': 'SSH',
  'transport.http': 'Remote',

  // —— 设计稿七态(展示层状态;与运行时四态的映射见 lib/format.ts)——
  'state.idle': 'Not connected',
  'state.connecting': 'Connecting',
  'state.auth': 'Sign-in required',
  'state.connected': 'Connected',
  'state.interrupted': 'Reconnecting',
  'state.error': 'Connection error',
  'state.locked': 'Locked',
  'state.installing': 'Installing',

  // —— 详情页 ——
  'detail.login': 'Sign in',
  'detail.openWorkspace': 'Open workspace',
  'detail.openingWorkspace': 'Opening workspace…',
  'detail.runtime': 'Runtime',
  'detail.relogin': 'Re-sign in',
  'detail.address': 'Address',
  'detail.deleteConfirm': 'This cannot be undone. Delete?',

  // —— 认证面板 ——
  'auth.title': 'Sign in required',
  'auth.titleOtp': 'Enter verification code',
  'auth.titleConnected': 'Connected',
  'auth.password': 'Password',
  'auth.otp': '6-digit verification code',
  'auth.backupCode': 'Backup code',
  'auth.useBackup': 'Use a backup code',
  'auth.useOtp': 'Use a verification code',
  'auth.submit': 'Sign in',
  'auth.submitting': 'Submitting…',
  'auth.locked': 'Too many failures. Wait {seconds}s',
  'auth.lockButton': 'Locked {seconds}s',
  'auth.credentialsLocalOnly':
    'Passwords and sessions are not saved by default; opt in under instance details to store them encrypted in the system keychain.',
  'auth.onboarding':
    'This instance still uses its initial password. Change it in the instance page first.',
  'auth.passwordForOtp': 'Password (submitted together with the code)',
  'auth.needReusedPassword': 'The password from this sign-in attempt is required',
  'auth.storedHint': 'Leave the password empty to sign in with the saved password',
  'auth.useStoredPassword': 'Sign in with the saved password',
  'auth.useStoredHint':
    'The password is read from the system keychain by the main process and is never shown here.',
  'auth.otpHint':
    'Two-factor authentication is enabled; a code will be requested after your password.',
  'auth.submitOtp': 'Submit',
  'auth.otpRequiredHint':
    'This step appears only when the instance has 2FA enabled; otherwise signing in with your password goes straight through.',

  // —— 凭据存储 ——
  'vault.title': 'Credential storage',
  'vault.backendKeychain': 'System keychain (safeStorage)',
  'vault.backendMemory': 'This session only (system keychain unavailable)',
  'vault.degraded':
    'The system keychain is unavailable: the checkboxes have no effect and vault credentials are kept in memory only, so they will not survive a restart.',
  'vault.rememberPassword':
    'Remember password (stored in the system keychain; unchecking deletes it immediately)',
  'vault.rememberSession': 'Remember sign-in: reuse session',
  'vault.clear': 'Clear remembered credentials',
  'vault.remembered': 'Credentials are remembered for this instance',
  'vault.notRemembered': 'No credentials are remembered for this instance',
  'vault.otpNeverStored':
    'TOTP secrets are never stored — they live only in your authenticator app.',

  // —— 设置页 ——
  'settings.title': 'Settings',
  'settings.language': 'Language',
  'settings.languageHint': 'Follow the system or choose manually',
  'settings.languageSystem': 'System',
  'settings.languageChinese': 'Chinese',
  'settings.languageEnglish': 'English',
  'settings.theme': 'Theme',
  'settings.themeSystem': 'System',
  'settings.themeLight': 'Light',
  'settings.themeDark': 'Dark',
  // 通用设置卡的分组标题：偏好开关与环境/缓存设置分列其下。
  'settings.general': 'Preferences',
  'settings.tray': 'Minimize to tray when the window closes',
  'settings.autoStart': 'Launch at login',
  'settings.notifications': 'Instance status notifications',
  'settings.preventSleepWhenRunning': 'Prevent system sleep while a local instance is running',
  'settings.preventSleepWhenRunningHint':
    'Keeps the system awake while a local instance runs so long tasks are not interrupted; closing the laptop lid still sleeps, and the display can still turn off',
  'settings.workspaceCache': 'Workspace cache size',
  'settings.workspaceCacheHint': 'Keeps recently used workspaces ready for faster switching',
  'settings.inheritShellEnv': 'Inherit login shell environment',
  'settings.inheritShellEnvHint':
    'Local instances inherit environment variables from your login shell (including .zshrc/.bashrc), matching your terminal; when off, only PATH is inherited',
  'settings.refreshEnv': 'Re-detect environment',
  'settings.refreshEnvHint':
    'After installing new tools (e.g. git/node), refresh the environment cache here to see PATH and variable changes; restart instances to apply, no app restart needed',
  // 按钮文案：动作是「刷新缓存」；有无新工具由刷新后的 diff 报告，不在此判断。
  'settings.refreshEnvAction': 'Refresh cache',
  // 刷新结果 toast：有变化列明细（PATH 条目与变量名），无变化/不可比各自成句。
  'settings.refreshEnvChangedTitle': 'Environment refreshed: changes found',
  'settings.refreshEnvNoChange': 'Environment refreshed; no changes',
  'settings.refreshEnvIncomparable':
    'Environment refreshed; environment unresolvable, nothing to compare',
  'settings.refreshEnvDiffPathAdded': 'PATH added: {list}',
  'settings.refreshEnvDiffPathRemoved': 'PATH removed: {list}',
  'settings.refreshEnvDiffVars': 'Variables: {added} added, {removed} removed, {changed} changed',
  'settings.refreshEnvFailed': 'Failed to refresh environment cache',
  'settings.refreshEnvRestartTitle': 'Restart instances to apply',
  'settings.refreshEnvRestartBody':
    'Environment cache refreshed. {count} local instance(s) are running. Restart them now to apply the new environment? Restarting briefly interrupts the workspaces in use.',
  'settings.refreshEnvRestartConfirm': 'Restart now',
  'settings.refreshEnvRestartLater': 'Later',
  'settings.refreshEnvRestarted': 'Restarted {count} instance(s) to apply the new environment',
  'settings.refreshEnvRestartFailed': 'Failed to restart some instances',
  'settings.dataDir': 'Data directory',
  // 数据目录提供「打开」控件。
  'settings.openDataDir': 'Open',
  'settings.openDataDirFailed': 'Failed to open the data directory',
  'settings.clearCredentials': 'Clear all remembered credentials',
  'settings.saved': 'Settings saved',
  'settings.saveFailed': 'Failed to save settings',
  'settings.cleared': 'All remembered credentials cleared',

  // —— 检查更新（应用自身版本，读 GitHub Release）——
  'settings.checkUpdate': 'Check for updates',
  'settings.checkingUpdate': 'Checking…',
  'settings.updateCheckFailed': 'Failed to check for updates',
  'settings.updateUpToDate': 'You are up to date (v{version})',
  'settings.updateAvailable': 'New version v{latest} available (you have v{current})',
  'settings.updateOpenRelease': 'View release',
  'settings.updateOpenReleaseFailed': 'Failed to open the release page',
  'settings.updateDialogTitle': 'New version v{version}',
  'settings.updateDialogCurrent': 'Current version v{current}',
  'settings.updateDialogMeta': 'Current version v{current} · published {date}',
  'settings.updateDialogNoNotes': 'This release has no notes.',
  'spaces.title': 'Space management',
  'spaces.summary': '{count} existing spaces · {size}',
  'spaces.description':
    'Manage isolated DSH_HOME directories created by Hub but not linked to an instance.',
  'spaces.empty': 'No isolated spaces to manage',
  'spaces.createInstance': 'Create instance with this space',
  'spaces.delete': 'Move to Trash',
  'spaces.trashTitle': 'Move to Trash',
  'spaces.trashConfirm': 'Move this space to the system Trash? You can restore it from there.',
  'spaces.trashFailed': 'Failed to move space',
  'spaces.trashed': 'Space moved to Trash',
  'spaces.instanceDetail': 'Instance details',
  'spaces.size': 'Size {size}',
  'spaces.modifiedAt': 'Modified {time}',
  'spaces.columnIndex': '#',
  'spaces.columnTitle': 'Title',
  'spaces.columnSize': 'Size',
  'spaces.columnModified': 'Last modified',
  'detail.instanceDetail': 'Instance details',

  // —— 新建向导 ——
  'wizard.stepTransport': 'Transport',
  'wizard.stepConfig': 'Configure',
  'wizard.stepConfirm': 'Confirm',
  'wizard.errName': 'Enter an instance name',
  'wizard.errHost': 'Enter a host or SSH alias',
  'wizard.errUsername': 'Enter an SSH username',
  'wizard.created': 'Created "{name}"',
  'wizard.startFailed': 'Failed to start',
  'wizard.title': 'New instance',
  'wizard.sub': 'Create a connectable dsh instance in three steps',
  'wizard.nextShortcut': '⌘D Next',
  'wizard.creating': 'Creating…',
  'wizard.create': 'Create',
  'wizard.nameLabel': 'Instance name',
  'wizard.namePlaceholder': 'e.g. Development · Daily',
  'wizard.nameHint': 'Local only; helps tell environments apart in the sidebar.',
  'wizard.advanced': 'Advanced (launcher / version / port)',
  'wizard.versionLabel': 'dsh version',
  'wizard.versionLatest': 'Follow latest',
  'wizard.versionLoading': 'Loading version list…',
  'wizard.versionFetchFailed': 'Failed to load version list: {msg}',
  'wizard.versionHint':
    'From the current registry: the latest 10 versions (newest first); defaults to your local version, and a selection pins it.',
  'wizard.externalDetected': 'A running dsh web was detected (127.0.0.1:{port})',
  'wizard.externalDetectedMany':
    '{n} running dsh web instances were detected; choose the one to adopt',
  'wizard.externalPickLabel': 'dsh to adopt',
  'wizard.currentWorkspace': 'Current workspace',
  'wizard.externalPatch': 'Patch: {patch}',
  'wizard.externalNoPatch': 'No patch in use',
  'wizard.connectExistingNote':
    'This connects directly to the current workspace; it will not install, start, or stop local dsh.',
  'wizard.createNewNote': 'This creates a new isolated instance using local dsh.',
  'wizard.useExistingExternal': 'Connect to the running workspace',
  'wizard.externalAccessLabel': 'Access token or full URL',
  'wizard.externalAccessHint':
    'Paste the full URL printed by dsh web, or just its token. After verification it is encrypted on this machine; update it in the instance details if dsh restarts with a new token.',
  'wizard.errExternalAccess': 'Enter the current workspace access token or full URL',
  'wizard.portLabel': 'Port',
  'wizard.portPlaceholder': 'Blank = auto-assign (30000+)',
  'wizard.profileLabel': 'Profile',
  'wizard.profilePlaceholder': 'Blank = web',
  'wizard.spaceLabel': 'Runtime space',
  'wizard.spaceIsolated': 'Isolated instance',
  'wizard.spaceShared': 'Shared space: ~/.dsh',
  'wizard.spaceSharedPath': 'Local path: {path}',
  'wizard.spaceHint':
    'The shared space reuses existing dsh config, plugins, and sessions; run only one instance at a time.',
  'wizard.errProfile': 'Profile cannot contain ..',
  'wizard.launcherLabel': 'Launcher',
  'wizard.launcherMissing': 'Not detected; dsh will be downloaded automatically',
  'wizard.launcherMissingHint':
    'None of dsh, dush, duush was detected; starting after creation will prompt to download dsh.',
  'wizard.hostLabel': 'Host (or ~/.ssh/config alias)',
  'wizard.hostPlaceholder': 'build-01.internal or build-01',
  'wizard.userLabel': 'Username',
  'wizard.userPlaceholder': 'dev',
  'wizard.sshPortLabel': 'SSH port',
  'wizard.remotePortLabel': 'Remote dsh port',
  'wizard.urlLabel': 'Instance URL',
  'wizard.urlHint':
    'Pasting a full URL parses it automatically; embedded credentials are not supported.',
  'wizard.confirmHint':
    'One last check — the name and address can still be changed in the instance details.',
  'wizard.dtName': 'Name',
  'wizard.dtTransport': 'Transport',
  'wizard.dtAddress': 'Address',
  'wizard.autoPort': '127.0.0.1 (port auto-assigned)',
  'wizard.noteLocal':
    'A local instance installs dsh and starts automatically, then opens the workspace.',
  'wizard.noteSsh':
    'The first connection verifies the server fingerprint before the encrypted channel is established.',
  'wizard.noteHttp': 'The sign-in mode was probed live in step two.',
  // 保存前显示直连 HTTP 实例的数据面明文警告。
  'wizard.cleartextWarning':
    'This address uses http://, so the data plane is cleartext: the password, verification code and session cookie travel over the network unencrypted. http instances work fine; an https endpoint or an SSH tunnel is simply more private if you want the data plane encrypted too.',
  'wizard.proxyLabel': 'Proxy',
  'wizard.proxyTypeLabel': 'Proxy type',
  'wizard.proxyNone': 'No proxy',
  'wizard.proxyHttp': 'HTTP proxy',
  'wizard.proxySocks5': 'SOCKS5 proxy',
  'wizard.proxyTypeHint':
    'Choose when the endpoint is reachable through a proxy; an HTTP proxy also handles https targets.',
  'wizard.proxyHostLabel': 'Proxy host',
  'wizard.proxyPortLabel': 'Proxy port',
  'wizard.proxyUsernameLabel': 'Proxy username (optional)',
  'wizard.proxyPasswordLabel': 'Proxy password (optional)',
  'wizard.proxyHint':
    'For an authenticated HTTP proxy, the password is stored in the system credential vault, not in the instance record.',
  'wizard.proxySocksNoAuth':
    'SOCKS5 proxies do not support username/password authentication; the proxy server must allow unauthenticated connections.',
  'wizard.proxyDetectHint':
    'Proxy enabled: the sign-in mode will be probed through it after the instance starts.',
  'wizard.errProxyHost': 'Proxy host is required',
  'wizard.errProxyPort': 'Proxy port must be between 1 and 65535',
  'wizard.errProxyPassword': 'A proxy password is required when a proxy username is set',
  'wizard.errProxySocksAuth': 'SOCKS5 proxies do not support username/password authentication',
  // 代理 schema 的验证文案是稳定 key，经 IPC 交给渲染层本地化，避免在 shared 层硬编码中文。
  'proxy.errPortNumber': 'Proxy port must be a number',
  'proxy.errPortInteger': 'Proxy port must be an integer',
  'proxy.errPortMin': 'Proxy port must be at least 1',
  'proxy.errPortMax': 'Proxy port must be at most 65535',
  'proxy.errHostRequired': 'Proxy host is required',
  'proxy.errHostTooLong': 'Proxy host must be at most 255 characters',
  'proxy.errHostFormat': 'Invalid proxy host (no whitespace, slashes, userinfo, or port)',
  'proxy.errUsernameRequired': 'Proxy username is required',
  'proxy.errUsernameTooLong': 'Proxy username must be at most 128 characters',
  'proxy.errPasswordEmpty': 'Proxy password is required',
  'proxy.errPasswordTooLong': 'Proxy password must be at most 1024 characters',
  'proxy.errSocksNoAuth': 'SOCKS5 proxies do not support username/password authentication',
  'proxy.errPasswordNeedsUsername': 'A proxy username is required when a proxy password is set',
  'proxy.errPasswordMissing': 'A proxy password is required when a proxy username is set',
  'wizard.errProxyUsername': 'A proxy username is required when a proxy password is set',
  'wizard.typeLocal': 'dsh running locally',
  'wizard.typeLocalDesc': 'Versions installed on demand, isolated',
  'wizard.typeSsh': 'Over an SSH tunnel',
  'wizard.typeSshDesc': 'Reuses system keys and ssh-agent',
  'wizard.typeHttp': 'Direct remote URL',
  'wizard.typeHttpDesc': 'Sign-in managed through the dsh gateway',
  'wizard.prev': 'Back',
  'wizard.next': 'Next',
  'wizard.sshAgentHint':
    'Reuses the system ssh-agent and ~/.ssh/config; key contents are never displayed or stored by the app.',
  'wizard.registryLabel': 'Registry mirror',
  'wizard.registryHint':
    'Default npm mirror for dsh downloads and plugin check/install. App-wide setting applied to all instances. Use npmmirror in China, npmjs elsewhere.',
  'wizard.registryNpmmirror': 'npmmirror (China)',
  'wizard.registryNpmjs': 'npmjs (Global)',
  'wizard.registryCustom': 'Custom',
  'wizard.registrySystem': 'Follow installer configuration',

  // —— 实例详情 ——
  'detail.loggedOut': 'Signed out',
  'detail.loggedOutDetail': 'The instance partition session was cleared',
  'detail.addressCopied': 'Address copied',
  'detail.copyFailed': 'Copy failed',
  'detail.deleteFailed': 'Delete failed',
  'detail.openViewFailed': 'Failed to open the view',
  'detail.openViewTimeout': 'Timed out opening the workspace; back to the detail view',
  'detail.startWorkspace': 'Start and open workspace',
  'detail.startFailed': 'Failed to start',
  'detail.overview': 'Overview',
  'detail.connection': 'Transport',
  'detail.copyAddress': 'Copy address',
  'detail.instanceManagement': 'Instance management',
  'detail.autoStartLabel': 'Start automatically with the app',
  'detail.autoStartHint':
    'Start this instance when Hub launches, so it does not need to be started manually.',
  'detail.autoRestartLabel': 'Restart on unexpected exit',
  'detail.autoRestartHint':
    'Recover automatically after an unexpected exit with 1s, 2s, 4s… backoff (capped at 30s). Manual stops do not restart and cancel pending retries.',
  'detail.instanceSettingsSaveFailed': 'Failed to save instance settings',
  'detail.loopback': 'local loopback',
  'detail.tunnelEncrypted': 'encrypted tunnel',
  'detail.direct': 'direct',
  'detail.sshPort': 'SSH port',
  'detail.remotePort': 'Remote port',
  'detail.tunnel': 'Tunnel',
  'detail.unassigned': 'not assigned',
  'detail.identityFile': 'Key',
  'detail.defaultAgentFirst': 'default (ssh-agent first)',
  'detail.authMode': 'Auth',
  'detail.proxy': 'Proxy',
  'detail.proxyNone': 'Direct (no proxy)',
  'detail.editProxy': 'Edit proxy',
  'detail.editProxySub': '{name}: applied immediately on save; an open workspace reloads.',
  'detail.editProxyHint':
    'The proxy lives on the instance session: changes apply to the embedded workspace and health probes alike.',
  'detail.proxySaved': 'Proxy saved',
  'detail.authNone': 'no sign-in required',
  'detail.authGateway': 'gateway (password + TOTP)',
  'detail.authAuto': 'auto-detect on connect',
  'detail.localSide': 'local',
  'detail.remoteSide': 'remote',
  'detail.dshVersion': 'dsh version',
  'detail.version.check': 'Check for updates',
  'detail.version.title': 'Version updates',
  'detail.version.checkHint': 'Check for a newer version',
  'detail.version.available': 'Version {latest} available',
  'detail.version.checking': 'Checking…',
  'detail.version.upToDate': 'Up to date',
  'detail.version.found': 'New version {latest} available (current {current})',
  'detail.version.upgrade': 'Upgrade',
  'detail.version.retry': 'Retry',
  'detail.version.details': 'View details',
  'detail.version.checkFailedSummary': 'Update check failed',
  'detail.version.upgradeFailedSummary': 'Upgrade failed',
  'detail.version.checkFailed': 'Check failed: {msg}',
  'detail.version.upgradeFailed': 'Upgrade failed: {msg}',
  'detail.version.phase.checking': 'Checking',
  'detail.version.phase.downloading': 'Downloading',
  'detail.version.phase.installing': 'Installing',
  'detail.version.phase.done': 'Done',
  'detail.version.reason.notLocal': 'Only local instances support version management',
  'detail.version.reason.runtimeExternal': 'Externally managed dsh is maintained by you',
  'detail.version.reason.globalUnmanaged':
    'System dsh is not an npm global install; upgrade it with its original installer',
  'detail.version.reason.globalNpmMissing':
    'System dsh is an npm global install, but no usable system npm was found; install npm, or make it resolvable from the login shell environment (nvm, asdf and similar are usually set up in .zshrc), refresh the environment cache in Settings, then check again',
  'detail.version.systemNpmGlobal':
    'System dsh (npm global: {prefix}) will be upgraded in place by Hub using system npm; terminals and instances using it will follow.',
  'detail.plugin.title': 'Plugins',
  'detail.plugin.install': 'Install plugin',
  'detail.plugin.refresh': 'Refresh',
  'detail.plugin.empty': 'No plugins installed for this instance',
  'detail.plugin.searchPlaceholder': 'Search name / package',
  'detail.plugin.searchLabel': 'Search plugins',
  'detail.plugin.noMatch': 'No matching plugins',
  'detail.plugin.loadFailed': 'Failed to load plugins: {msg}',
  'detail.plugin.loading': 'Loading plugins…',
  'detail.plugin.checkUpdate': 'Check update',
  'detail.plugin.checking': 'Checking…',
  'detail.plugin.notChecked': 'Not checked',
  'detail.plugin.checkQueued': 'Queued…',
  'detail.plugin.recheck': 'Check again',
  'detail.plugin.retryCheck': 'Retry check',
  'detail.plugin.checkCurrentList': 'Check current list ({count})',
  /** 批量检查结论：只在右下角 toast 与底部信息栏出现，插件卡内不渲染检查日志。 */
  'detail.plugin.checkResult.title': 'Check complete',
  'detail.plugin.checkResult.updates': '{count} with updates available',
  'detail.plugin.checkResult.incompatible': '{count} incompatible with this dsh',
  'detail.plugin.checkResult.failed': '{count} check(s) failed',
  'detail.plugin.checkResult.skipped': 'Skipped {count} ({reasons})',
  'detail.plugin.checkResult.skippedLocked': 'locked {count}',
  'detail.plugin.checkResult.skippedSource': 'source unsupported {count}',
  'detail.plugin.checkResult.skippedBusy': 'busy {count}',
  'detail.plugin.checkResult.upToDate': 'The current list is up to date',
  /** 批量检查被插件操作打断：结果作废，只提示已检查多少项。 */
  'detail.plugin.checkAbortedTitle': 'Check stopped',
  'detail.plugin.checkAbortedBody':
    'Checked {count}; a plugin operation is running, so the remaining checks stopped. Check again once it finishes.',
  'detail.plugin.profileBusy': 'A plugin operation is running on this profile',
  'detail.plugin.lockVersion': 'Lock version',
  'detail.plugin.unlockVersion': 'Unlock version',
  'detail.plugin.lockVersionHint':
    'Lock the current version {version}: Hub will skip checks and updates for this plugin. Enabling and disabling are unaffected. Click again to unlock.',
  'detail.plugin.unlockVersionHint':
    'Locked at {version}. Hub will not check or update this plugin. Click to unlock, then check again manually.',
  'detail.plugin.versionLocked': 'Locked at {version}',
  'detail.plugin.versionChangedExternally': 'Version changed externally',
  'detail.plugin.lockFailed': 'Failed to save version lock',
  'detail.plugin.lockSaving': 'Saving the version lock. Please wait.',
  'detail.plugin.sourceState.file': 'Locally maintained',
  'detail.plugin.sourceState.github': 'Git source',
  'detail.plugin.sourceState.bundled': 'Updated with dsh',
  'detail.plugin.availableVersions': '{count} newer versions',
  'detail.plugin.selectVersion': 'Select version',
  'detail.plugin.selectVersionLabel': 'Select version · newer versions: {count}',
  'detail.plugin.selectVersionHint':
    'Newer versions found: {count}. Review versions and compatibility before confirming installation; nothing installs immediately. Prereleases are hidden by default.',
  'detail.plugin.currentVersion': 'Current {version}',
  'detail.plugin.versionContinue': 'Continue to confirmation',
  'detail.plugin.versionDefaultNote':
    'Only compatible, non-deprecated stable releases are recommended. Selecting does not install.',
  'detail.plugin.showPrerelease': 'Show prereleases',
  'detail.plugin.newerVersions': 'Newer versions',
  'detail.plugin.noStableUpdate': 'No stable update',
  'detail.plugin.noUpdate': 'No updates',
  'detail.plugin.noUpdateHint':
    'No newer version was found in this check. Check again for the latest results.',
  'detail.plugin.versionRecommended': 'Recommended',
  'detail.plugin.versionPrerelease': 'Prerelease',
  'detail.plugin.versionNotBundle': 'No valid bundle declaration; cannot install',
  'detail.plugin.versionDeprecated': 'Deprecated: {reason}',
  'detail.plugin.prereleaseHidden':
    'Prereleases are available; enable the option above to view them.',
  'detail.plugin.versionsOmitted': 'Bounded catalog: {count} more versions omitted.',
  'detail.plugin.catalogStale': 'The installed version changed. Refresh the list and check again.',
  'detail.plugin.installConfirmHint': 'Review the version and options, then click Install',
  'detail.plugin.overriddenHint': 'Higher-priority settings override "{name}"; it is not active.',
  'detail.plugin.operation.queued': 'Waiting for serial upgrade',
  'detail.plugin.operation.paused': 'Upgrade queue paused',
  'detail.plugin.queue.action': 'Queue upgrade',
  'detail.plugin.queue.title': 'Confirm queued upgrade',
  'detail.plugin.queue.confirm': 'Add to install queue',
  'detail.plugin.queue.installNow': 'Confirm installation',
  'detail.plugin.queue.toolbar': 'Install queue ({count})',
  'detail.plugin.queue.managerTitle': 'Install queue',
  'detail.plugin.queue.empty': 'The install queue is empty',
  'detail.plugin.queue.accepted': '{name}@{version} added to queue',
  'detail.plugin.queue.waiting':
    'Preparing approval; waiting up to 30 seconds for the current plugin operation if needed.',
  'detail.plugin.queue.cached':
    'Based on the checked snapshot at {time}; version, source and risk will be revalidated before execution.',
  'detail.plugin.queue.fresh': 'Current version and source verified; revalidated before execution.',
  'detail.plugin.queue.note':
    'Each exact version is confirmed separately and runs in order. Failure or changed approval pauses the queue. Hub exit does not replay it.',
  'detail.plugin.queue.securityAck':
    'I have reviewed the security report and accept the risks for this exact version',
  'detail.plugin.queue.count': '{count} queued',
  'detail.plugin.queue.view': 'View queue',
  'detail.plugin.queue.resume': 'Resume queue',
  'detail.plugin.queue.resuming': 'Revalidating…',
  'detail.plugin.queue.paused': 'Queue paused',
  'detail.plugin.queue.running': 'In progress',
  'detail.plugin.queue.pending': 'Waiting',
  'detail.plugin.queue.runningNote': 'Running {name}; the rest continue in order when it finishes.',
  'detail.plugin.queue.pendingNote': 'Starts in order after the current upgrade finishes.',
  'detail.plugin.queue.order': 'Execution order',
  'detail.plugin.queue.positionLabel': 'Queue position',
  'detail.plugin.queue.total': '{count} total',
  'detail.plugin.queue.technical': 'Technical details',
  'detail.plugin.queue.operationId': 'Operation ID',
  'detail.plugin.queue.positionShort': 'Item {position}',
  'detail.plugin.queue.footHint':
    'Resume processes the remaining entries in order; started upgrades are not rolled back.',
  'detail.plugin.queue.reconfirm':
    'Approval changed. Cancel this item and confirm version and risk again.',
  'detail.plugin.queue.quarantined': 'Profile is quarantined. Complete recovery before resuming.',
  'detail.plugin.queue.position': '#{position} · {name}@{version}',
  'detail.plugin.queue.busy': 'This plugin is already running or queued',
  'detail.plugin.queue.cachedCatalog':
    'Using the previously checked version catalog; approval and execution will revalidate it.',
  'detail.plugin.queue.inventoryCached':
    'Showing the stable inventory snapshot from {time}; refresh after active upgrades complete.',
  'detail.plugin.queue.inventoryCachedTitle': 'Using a stable inventory snapshot',
  'detail.plugin.queue.uncertain':
    'Submission outcome is unknown. Check operation status; do not submit again.',
  'detail.plugin.queue.verifySubmission': 'Check submission status',
  'detail.plugin.queue.intentLimit':
    'Unverified submissions are pending. Check existing operation outcomes first.',
  'detail.plugin.operation.preparing': 'Preparing resources and checking identity',
  'detail.plugin.operation.stopping': 'Stopping instance',
  'detail.plugin.operation.removing': 'Removing old version',
  'detail.plugin.operation.installing': 'Installing exact version',
  'detail.plugin.operation.validating': 'Validating installation',
  'detail.plugin.operation.applying': 'Restoring enabled state',
  'detail.plugin.operation.restoring': 'Restoring original version',
  'detail.plugin.operation.done': 'Operation complete',
  'detail.plugin.operation.error': 'Operation failed / verify the result',
  'detail.plugin.operation.cancelled': 'Cancelled',
  'detail.plugin.operation.waiting': 'Waiting for main-process operation state',
  'detail.plugin.operation.queryFailed':
    'Operation state unavailable: {msg}. Verify the result before retrying.',
  'detail.plugin.operation.cancel': 'Cancel preparation',
  'detail.plugin.operation.cancelling': 'Requesting cancellation…',
  'detail.plugin.operation.cancelRejected':
    'The operation can no longer be cancelled. Wait for completion or recovery.',
  'detail.plugin.checkAll': 'Check all',
  'detail.plugin.checkingAll': 'Checking…',
  'detail.plugin.checkLocked': 'Check all is running; single checks unlock when it finishes',
  'detail.plugin.lastChecked': 'Last checked: {time}',
  'detail.plugin.checkUnsupported':
    'Plugins installed from a local path or GitHub do not support npm update checks',
  'detail.plugin.upgradeTo': 'Upgrade to {version}',
  'detail.plugin.upgrading': 'Upgrading…',
  'detail.plugin.uptodate': 'Up to date',
  'detail.plugin.incompatible':
    'v{latest} requires dsh {peer}; current {current} does not satisfy it',
  'detail.plugin.incompatibleUnknown':
    'v{latest} requires dsh {peer}; current dsh version is unknown, compatibility cannot be determined',
  'detail.plugin.checkFailed': 'Check failed: {msg}',
  'detail.plugin.remove': 'Uninstall',
  'detail.plugin.removing': 'Uninstalling…',
  'detail.plugin.autoDisabledTitle': 'Incompatible plugins disabled',
  'detail.plugin.autoDisabledBody':
    'dsh {dshVersion} is incompatible with these plugins, so they were disabled to avoid startup problems: {list}. Upgrade them, then re-enable them in the list.',
  'detail.plugin.autoDisabledSummary':
    'These plugins are incompatible with dsh {dshVersion} and were disabled to avoid startup problems.',
  'detail.plugin.autoDisabledHint': 'Upgrade the plugins, then re-enable them in the list.',
  'detail.plugin.autoDisabledDismiss': 'OK',
  'detail.plugin.log.autoDisabled': 'Incompatible with dsh {dshVersion}; disabled: {list}',
  'detail.plugin.disable': 'Disable',
  /** 开关的读屏/悬停说明：开=启用（已加载），关=禁用（已装但未加载）。 */
  'detail.plugin.enableToggle': 'Enabled (loaded)',
  'detail.plugin.enable': 'Enable',
  'detail.plugin.disabled': 'Disabled',
  'detail.plugin.enableFailed': 'Failed to enable: {msg}',
  'detail.plugin.disableFailed': 'Failed to disable: {msg}',
  'detail.plugin.cannotDisable':
    'This plugin loads with its host bundle and cannot be disabled individually',
  'detail.plugin.removeFailed': 'Failed to uninstall: {msg}',
  'detail.plugin.installFailed': 'Failed to install: {msg}',
  'detail.plugin.upgradeFailed': 'Failed to upgrade: {msg}',
  'detail.plugin.removeConfirmTitle': 'Uninstall plugin',
  'detail.plugin.removeConfirmBody': 'Uninstall "{name}"? This instance will no longer load it.',
  'detail.plugin.restartTitle': 'Restart required',
  'detail.plugin.restartBody':
    'Changes to "{name}" are saved but not yet applied to this instance. They take effect after a restart. Restart now?',
  'detail.plugin.restartNow': 'Restart now',
  'detail.plugin.restartLater': 'Later',
  /** 实例未运行：改动已保存，下次启动自然生效。 */
  'detail.plugin.savedHint': '"{name}" is saved and takes effect when the instance starts.',
  /** 运行中且 HMR 可用（全新安装/启用禁用/卸载）：已热生效，无需重启。 */
  'detail.plugin.appliedHint': '"{name}" is already active — no restart needed.',
  'detail.plugin.mutationDone': 'Plugin updated',
  'detail.plugin.installTitle': 'Install plugin',
  'detail.plugin.installLabel': 'Plugin identifier',
  'detail.plugin.installPlaceholder': 'npm name / name@version / github:owner/repo / file:path',
  'detail.plugin.installHint':
    'Accepts an npm name (optionally @version), a GitHub repo, or a local path.',

  // —— 安装两步：第一步（确定版本）——
  'detail.plugin.installSource': 'Install source',
  'detail.plugin.installResolve': 'Confirm',
  'detail.plugin.installResolving': 'Resolving…',
  'detail.plugin.installResolveHint':
    'Without a version, the newest release is resolved from the selected source',
  'detail.plugin.installSafety':
    'Make sure the plugin source is trustworthy. Plugins run on this machine with your permissions, so an unknown plugin can damage DSH or read and leak your data.',
  'detail.plugin.resolveFailed': 'Cannot resolve the version: {msg}',

  // —— 安装/升级确认区（第二步，两者共用）——
  'detail.plugin.confirmInstallSection': 'To install',
  'detail.plugin.confirmUpgradeSection': 'To upgrade to',
  'detail.plugin.confirmPlugin': 'Plugin',
  'detail.plugin.confirmVersion': 'Version',
  'detail.plugin.confirmSourceNpm': 'npm registry',
  'detail.plugin.confirmSourceGithub': 'GitHub repository',
  'detail.plugin.confirmSourceFile': 'Local path',
  'detail.plugin.confirmDownloads': 'Downloads (30d)',
  'detail.plugin.confirmDownloadsNote': 'npm official',
  'detail.plugin.confirmCompat': 'dsh compatibility',
  'detail.plugin.confirmCompatOk': 'satisfied',
  'detail.plugin.confirmCompatFail': 'not satisfied',
  'detail.plugin.confirmCompatUnknown': 'cannot be determined',
  'detail.plugin.confirmInstalledSame': 'Installed {version} · same version (reinstall)',
  'detail.plugin.confirmUninstalled': 'Not installed',
  'detail.plugin.confirmRisk': 'I understand the risk and still want to install',
  'detail.plugin.confirmEnableAfter': 'Enable after install',
  'detail.plugin.confirmEnableAfterHint': 'When cleared, the plugin is installed but left disabled',
  'detail.plugin.confirmInputChanged': 'Confirm again after editing the identifier',
  'detail.plugin.installAction': 'Install {version}',
  'detail.plugin.reinstallAction': 'Reinstall {version}',
  'detail.plugin.upgradeTitle': 'Upgrade plugin',
  'detail.plugin.upgradeKeepState':
    'Upgrading does not change the enabled state: a disabled plugin stays disabled.',
  'detail.plugin.upgradeInterruptNote':
    'Enabled state is preserved; plugin features are briefly interrupted while switching versions.',
  'detail.plugin.upgradeRunningNote':
    'You can continue in the background. Details are in the activity log.',
  'detail.plugin.upgradeBackground': 'Send to background',
  'detail.plugin.installRunningNote':
    'Preparation can be cancelled. Once writing starts, only backgrounding is available; phases and results come from the main process',
  'detail.plugin.installBackground': 'Run in background',
  'detail.plugin.installBackgroundRunning': 'Installing in background: {specs}',
  'detail.plugin.upgradeFailedInline': 'Failed to upgrade: {msg}',

  // —— 更新内容（确认区懒加载）——
  'detail.plugin.releaseNotesTitle': "What's new",
  'detail.plugin.releaseNotesLoading': 'Loading…',
  'detail.plugin.releaseNotesEmpty': 'No release notes found for this version',
  'detail.plugin.releaseNotesTruncated':
    'Truncated for length; see the release page for the full text',
  'detail.plugin.releaseNotesOpen': 'Open release page',
  'detail.plugin.releaseNotesSourceGithub': 'GitHub release',
  'detail.plugin.releaseNotesSourceChangelog': 'Repository CHANGELOG',
  'detail.plugin.installSubmit': 'Install',
  'detail.plugin.installing': 'Installing…',
  'detail.plugin.installed': 'Installed',
  'detail.plugin.source.npm': 'npm',
  'detail.plugin.source.github': 'GitHub',
  'detail.plugin.source.file': 'local',
  'detail.plugin.source.unknown': 'unknown',
  'detail.plugin.field.name': 'Name',
  'detail.plugin.field.description': 'Description',
  'detail.plugin.field.author': 'Author',
  'detail.plugin.field.license': 'License',
  'detail.plugin.field.installDir': 'Local install directory',
  'detail.plugin.field.github': 'GitHub',
  'detail.plugin.field.githubRepo': 'GitHub repository',
  'detail.plugin.field.githubSource': 'GitHub install source',
  'detail.plugin.field.npm': 'npm',
  'detail.plugin.field.published': 'Published',
  'detail.plugin.field.compat': 'Compatibility',
  'detail.plugin.field.deps': 'Dependencies',
  'detail.plugin.publishedUnknown': 'Run check to fetch',
  'detail.plugin.depsNone': 'none',
  'detail.plugin.openLinkFailed': 'Failed to open link',
  'detail.plugin.log.installing': 'Installing plugin {spec}',
  'detail.plugin.log.installed': 'Plugin installed: {spec}',
  'detail.plugin.log.installFailed': 'Failed to install {spec}: {msg}',
  'detail.plugin.log.upgrading': 'Upgrading {name} to {version}',
  'detail.plugin.log.upgraded': '{name} upgraded to {version}',
  'detail.plugin.log.upgradeFailed': 'Failed to upgrade {name}: {msg}',
  'detail.plugin.log.removing': 'Uninstalling {name}',
  'detail.plugin.log.removed': '{name} uninstalled',
  'detail.plugin.log.removeFailed': 'Failed to uninstall {name}: {msg}',
  'detail.plugin.log.enabling': 'Enabling {name}',
  'detail.plugin.log.disabling': 'Disabling {name}',
  'detail.plugin.log.enabled': '{name} enabled',
  'detail.plugin.log.disabled': '{name} disabled',
  'detail.plugin.log.enableFailed': 'Failed to enable {name}: {msg}',
  'detail.plugin.log.disableFailed': 'Failed to disable {name}: {msg}',
  'detail.plugin.log.restartHint': 'Changes to {name} take effect after restarting the instance',
  'detail.plugin.log.savedHint': '{name} saved; takes effect when the instance starts',
  'detail.plugin.log.appliedHint': '{name} is already active; no restart needed',
  /** 启用不兼容插件时主进程先授予精确版本豁免（allow-version --accept-risk），信息栏留痕。 */
  'detail.plugin.log.exemptionGranted':
    'Granted compatibility exemption for {name}@{version} on dsh {dshVersion} (allow-version --accept-risk)',
  /** 检查更新的信息栏记录：有更新与异常写入，已最新不写（避免每次检查刷屏）。 */
  'detail.plugin.log.updateAvailable':
    'Update check: {name} has a new version {latest} (installed {current})',
  'detail.plugin.log.incompatible':
    'Check warning: {name} {latest} requires dsh {peer}, current {current}',
  'detail.plugin.log.checkFailed': 'Update check failed: {name} — {msg}',
  'detail.plugin.log.loadFailed': 'Failed to load plugin list: {msg}',
  'detail.plugin.log.checkAllUpdates':
    'Update check complete: {count} plugin(s) with new versions ({list})',
  'detail.plugin.log.checkAllIncompatible':
    'Check warning: {count} plugin(s) incompatible with the current dsh ({list})',
  'detail.plugin.log.checkAllFailed': 'Update check failed for {count} plugin(s) ({list})',
  'detail.plugin.log.checkAllDone': 'Batch check complete: checked {count}, {detail}',
  'detail.plugin.log.checkAllAborted':
    'Check stopped: checked {count}, a plugin operation is running',
  'detail.plugin.exemptionGrantedTitle': 'Compatibility exemption granted',
  'detail.plugin.exemptionGrantedBody':
    '"{name}@{version}" is incompatible with dsh {dshVersion}; an exemption was granted at your action (risk accepted) and the plugin was enabled. It may crash or lose data.',
  'detail.plugin.upgradeBlocked':
    'v{latest} requires dsh {peer}; current {current} does not satisfy it — upgrade blocked',
  'runtime.confirm.downloadTitle': 'No reusable dsh runtime found',
  'runtime.confirm.downloadBody':
    'No usable dsh was found in the hub store or on PATH. @deepseek-ai/dsh@{version} must be downloaded (the first download can be slow). Continue?',
  'runtime.confirm.downloadAccept': 'Download & start',
  'runtime.confirm.downloadHint': 'Cancelling skips the download and stops this start.',
  'runtime.confirm.downloadRegistry': 'Download from: {registry}',
  'runtime.confirm.downloadRegistryDefault': 'Download from: default installer configuration',
  'runtime.confirm.upgradeTitle': 'Upgrade system dsh?',
  'runtime.confirm.upgradeBody':
    'This instance uses the shared ~/.dsh space and runs system dsh from PATH (current {current}, latest {latest}). Hub will upgrade it in place to {latest} with system npm, writing to {prefix}; terminals and instances using it will follow. The instance stops during the upgrade and starts again afterwards.',
  'runtime.confirm.upgradeAccept': 'Upgrade with system npm',
  'runtime.confirm.upgradeHint':
    'Only that npm global directory is written; Hub runtimes are untouched.',
  'runtime.confirm.buildTitle': 'Allow dsh dependency install scripts?',
  'runtime.confirm.buildBody':
    'Installing @deepseek-ai/dsh@{version} requires install scripts from the following dependency packages. Review each package. Approval is saved for each exact dependency version in this dsh version’s private workspace, not for other dsh versions or global installations.',
  'runtime.confirm.buildWarning':
    'These scripts will run with your current user permissions and can access your files and the network. Later retries or repairs may run the same approved exact version again without asking if the source is unchanged. Changing registry sources requires approval again. Allow them only if you trust these packages.',
  'runtime.confirm.buildPackages': 'Dependency packages requesting install scripts',
  'runtime.confirm.buildAccept': 'Allow these scripts & continue',
  'runtime.confirm.buildHint':
    'Approval is saved for this version. Cancelling stops this installation.',
  'detail.log.title': 'Install & runtime log',
  'detail.log.empty': 'No log yet',
  'detail.log.clear': 'Clear',
  'detail.log.copy': 'Copy',
  'detail.log.copied': 'Log copied',
  'detail.log.more': 'More',
  'detail.log.openDir': 'Open log folder',
  'detail.port': 'Port',
  'detail.runCommand': 'Run command',
  'detail.dataDirTitle': 'Isolated DSH_HOME for this instance',
  'detail.stop': 'Stop instance',
  'detail.stopping': 'Stopping…',
  'detail.stopFailed': 'Failed to stop',
  'detail.stopped': 'Instance stopped',
  'detail.restart': 'Restart instance',
  'detail.restarting': 'Restarting…',
  'detail.restartFailed': 'Failed to restart',
  'detail.disconnect': 'Disconnect workspace',
  'detail.openInBrowser': 'Open in browser',
  'detail.openInBrowserFailed': 'Failed to open in browser',
  'detail.copyToken': 'Copy token',
  'detail.copyTokenFailed': 'Failed to copy token',
  'detail.tokenCopied': 'Access token copied',
  'detail.errTokenLocalOnly': 'Only local instances support copying an access token',
  'detail.errTokenMissing': 'No access token to copy',
  'detail.errCopyTokenUnavailable': 'Copying the access token is unavailable',
  'detail.openDir': 'Open instance folder',
  'detail.openDirFailed': 'Failed to open instance folder',
  'detail.openLogDirFailed': 'Failed to open log folder',
  'detail.disconnected': 'Workspace disconnected',
  'detail.externalTitle': 'dsh web already running on this machine',
  'detail.externalCount': '{n} detected',
  'detail.externalBody':
    'These are dsh processes you started yourself (hub never terminates them). Adopt one to open its view directly instead of starting another.',
  'detail.externalPatch': 'patch',
  'detail.externalNoPatch': 'no patch',
  'detail.adopt': 'Adopt',
  'detail.adopting': 'Adopting…',
  'detail.adopted': 'Adopted external dsh web',
  'detail.adoptFailed': 'Adopt failed',
  'detail.externalTokenTitle': 'Local dsh access token',
  'detail.externalTokenBody':
    'The access token can change when another process restarts dsh. Paste the latest token or full URL, then reconnect.',
  'detail.externalTokenUpdate': 'Update token and connect',
  'detail.externalTokenUpdating': 'Updating…',
  'detail.externalDataDir': '(external process, managed by you)',
  'detail.deleteInstance': 'Delete instance',
  'detail.deleteTitle': 'Delete instance',
  'detail.deleteCannotUndo': 'This cannot be undone',
  'detail.deleteSpace': 'Also move the isolated space to Trash',
  'detail.missingHint': 'This instance no longer exists.',
  'detail.logout': 'Sign out',
  'detail.deleted': 'Deleted "{name}"',
  // 直连 HTTP 实例持续显示数据面明文警告。
  'detail.cleartextWarning':
    'Unencrypted connection: a direct http:// endpoint has a cleartext data plane, so the password, verification code and session cookie travel over the network unencrypted. http instances work fine; an https endpoint or an SSH tunnel is simply more private if you want the data plane encrypted too.',
  'detail.cleartextBadge': 'Unencrypted',

  // —— 实例编辑 ——
  'edit.openButton': 'Edit',
  'edit.title': 'Edit instance',
  'edit.sub':
    '{name}: the transport cannot be changed after creation; other fields can be edited any time.',
  'edit.nameLabel': 'Name',
  'edit.nameRequired': 'Name is required',
  'edit.notesLabel': 'Notes',
  'edit.authModeLabel': 'Authentication',
  'edit.authModeAuto': 'Auto-detect',
  'edit.authModeNone': 'No login',
  'edit.authModeGateway': 'Gateway login',
  'edit.authModeHint': 'Auto-detect probes the endpoint when connecting',
  'edit.portLabel': 'Port',
  'edit.portPlaceholder': 'Empty = auto-assign',
  'edit.launcherLabel': 'Launcher',
  'edit.launcherHint':
    'Hub fixes web, the loopback host, port, and --no-open. Changes apply on the next start.',
  'edit.profileLabel': 'Profile',
  'edit.profilePlaceholder': 'Empty = web',
  'edit.profileInvalid': 'Profile must be a relative path without .. or a leading -',
  'edit.registryInvalid':
    'The mirror must be an https URL (loopback http is allowed for local mirrors)',
  'edit.hostLabel': 'Host',
  'edit.usernameLabel': 'Username',
  'edit.remotePortLabel': 'Remote port',
  'edit.identityLabel': 'Identity file',
  'edit.identityPlaceholder': 'Empty = default (agent first)',
  'edit.sshRequired': 'Host, username and remote port are required',
  'edit.endpointLabel': 'Endpoint URL',
  'edit.endpointHint': 'http/https only; inline credentials are rejected',
  'edit.endpointRequired': 'Endpoint URL is required',
  'edit.proxyTypeLabel': 'Proxy',
  'edit.proxyHint':
    'Changes take effect on the next start; the password is stored only in the system credential vault.',
  'edit.proxyRequired': 'Proxy host is required',
  'edit.proxyPortInvalid': 'Proxy port must be between 1 and 65535',
  'edit.proxyPasswordKeep': 'Leave empty to keep the saved password',
  'edit.proxyClearPassword': 'Forget the saved proxy password',
  'edit.proxyPasswordHint':
    'Fill in username and password only if the proxy requires authentication; removing the proxy also forgets the password.',
  'edit.proxyUsernameRequired': 'A proxy username is required when a proxy password is set',
  'edit.proxyPasswordRequired': 'A password is required when adding or changing the proxy username',
  'edit.proxyPasswordClearConflict':
    'To clear the proxy password, also remove the username or turn the proxy off',
  'edit.saved': 'Saved',
  'edit.failed': 'Failed to save',
  'edit.restartHint': 'Instance is running: port and config changes take effect on next start.',
  'detail.deleteBody':
    'Local sign-in data and connection history are removed too; the remote dsh itself is unaffected.',
  'detail.delete': 'Delete',

  // —— SSH 指纹/口令对话框 ——
  'ssh.hostKeyChangedTitle': 'Server fingerprint changed',
  'ssh.hostKeyTitle': 'Confirm connection security',
  'ssh.hostKeyChangedSub': 'differs from what was trusted before',
  'ssh.hostKeyNewSub': 'verify the identity before first connecting',
  'ssh.hostKeyChangedHint':
    'Connection refused: this app never overwrites a trusted fingerprint during a connection. Verify with the server administrator first; if the server really was re-keyed, use "Forget this host key" to verify it again.',
  'ssh.hostKeyNewHint': 'Confirming writes it to the app-private known_hosts',
  'ssh.hostKeyMismatch':
    'The fingerprint this server presents differs from the trusted one. The connection was refused.',
  'ssh.askpassTitle': 'SSH passphrase required',
  'ssh.askpassTransient':
    'The passphrase is used for this connection only and is never written to disk or logs',
  'ssh.askpassLabel': 'Passphrase / key passphrase',
  'ssh.trustAndConnect': 'This is my server — trust and connect',
  'ssh.changedWarning':
    'This can be a reinstall or key rotation, but it can also be a man-in-the-middle attack. To avoid trusting the wrong key, this app never overwrites a trusted fingerprint during a connection; once you have confirmed the server really was re-keyed, use "Forget this host key" to verify it as a first-time host.',
  // 显式删除已保存的指纹后，下一次连接会重新执行 TOFU 确认。
  'ssh.forgetHostKey': 'Forget this host key',
  'ssh.forgetTitle': 'Forget this host key',
  'ssh.forgetIrreversible':
    'Irreversible: it only clears the local record; the server is unaffected',
  'ssh.forgetConfirm': 'Forget it',
  'ssh.forgetBody':
    'This deletes the trusted fingerprint stored on this machine for that host. The next connection verifies the new fingerprint as a first-time host — do this only once you have confirmed that the new fingerprint really belongs to that server.',
  'ssh.forgetDone': 'Host key forgotten; the next connection will verify it again',
  'ssh.forgetFailed': 'Could not forget the host key',
  'ssh.untrustedHint':
    '"{target}" has not been trusted yet. Check that the fingerprint below matches the server.',
  'ssh.previouslyTrusted': 'Previously trusted: ',
  'ssh.continue': 'Continue',

  // —— 总览表格 ——
  'home.statInstances': 'instances — one place for local, SSH and remote',
  'home.statConnected': 'connected with a healthy channel',
  'home.statAttention': 'need attention — sign in or retry',
  'home.allInstances': 'All instances',
  'home.liveStatus': 'Status updates live',
  'home.colInstance': 'Instance',
  'home.colType': 'Type',
  'home.colStatus': 'Status',
  'home.colAddress': 'Address',
  'home.colVersion': 'Version',
  'home.colActions': 'Actions',
  'home.loadingList': 'Loading instance list',
  'home.listErrorTitle': 'Failed to load instance list',
  'home.listErrorRetry': 'Retry',
  'home.heroTitle': '{n} instances connected',
  'home.heroBody':
    'Local, SSH and remote instances all live here. Once connected, the workspace is embedded in the app, reconnects automatically, and remote sign-in with TOTP no longer needs a browser.',
  'home.viewDetail': 'View details',

  // —— SSH 密钥预览 ——
  'keyPreview.failed': 'Key resolution failed',
  'keyPreview.hint': 'Fill in the host and the key to be used is shown automatically.',
  'keyPreview.resolving': 'Resolving the key to use…',
  'keyPreview.none':
    'No usable key found (agent {agent}, and no default private key resolved). Start ssh-agent and load a key, or switch to password authentication.',
  'keyPreview.agentUnavailable': 'not running',
  'keyPreview.agentEmpty': 'empty',
  'keyPreview.using': 'Using key: ',
  'keyPreview.defaultKey': 'default private key',
  'keyPreview.alternates': '{n} more available',
  'keyPreview.explicit': 'instance pins a private key',

  // —— 网址探测 ——
  'detect.gateway':
    'Login gateway detected (password + TOTP); the sign-in panel opens after creation',
  'detect.none': 'No authentication required; reachable directly',
  'detect.browserAuth':
    "dsh's built-in browser auth detected; it self-authenticates inside the instance page",
  'detect.unreachable':
    'Endpoint is unreachable right now; you can still create it and it will retry on connect',
  'detect.unknown': 'Could not identify the auth mode; it will be determined on connect',
  'detect.failed': 'Detection failed',
  'detect.hint': 'Paste a full URL to detect whether sign-in is required.',
  'detect.probing': 'Probing the endpoint…',

  // —— 托盘 ——
  'notify.connected': 'Connected',
  'notify.error': 'Error',
  'tray.show': 'Show window',
  'tray.quit': 'Quit DSH Hub',
  'tray.status': '{count} running',

  // —— 实例分区下载 ——
  'download.save.title': 'Save downloaded file',
  'download.save.button': 'Save',
  'download.interrupted.title': 'Download interrupted',
  'download.interrupted.body': '{name} did not save completely; the connection may have dropped.',

  // —— 关于 ——
  'about.title': 'About DSH Hub',
  'about.open': 'About',
  'about.sectionHint': 'Version, homepage, runtime components and dependencies',
  'about.homepage': 'Homepage',
  'about.build': 'Build',
  'about.buildTime': 'Build time',
  'about.components': 'Runtime components',
  'about.dependencies': 'Third-party dependencies',
  'about.depsShow': 'Show',
  'about.depsHide': 'Hide',
  'about.copyright': 'Copyright © 2026 xbzbing',

  // —— 插件安装安全检查 ——
  'detail.plugin.security.title': 'Security check',
  'detail.plugin.security.refresh': 'Re-check',
  'detail.plugin.security.refreshing': 'Checking…',
  'detail.plugin.security.checking': 'Downloading and checking the plugin package…',
  'detail.plugin.security.checkFailed': 'Security check did not finish: {msg}',
  'detail.plugin.security.verdict.pass': 'No obvious risks found',
  'detail.plugin.security.verdict.warn': '{count} items need attention',
  'detail.plugin.security.verdict.blocked': 'Installation blocked',
  'detail.plugin.security.verdict.blockedOverridable': 'High risk, install optional',
  'detail.plugin.security.verdict.unavailable': 'Essential checks incomplete',
  'detail.plugin.security.verdict.disabled': 'Pre-install security check is off',
  'detail.plugin.security.summary.pass':
    'No obvious risks found. Static checks reduce risk but cannot guarantee a plugin is safe.',
  'detail.plugin.security.summary.warn':
    'Review the items below; you can still install after confirming.',
  'detail.plugin.security.summary.blocked':
    'High-risk issues found; installation cannot continue. Choose another version or source.',
  'detail.plugin.security.summary.blockedOverridable':
    'Static checks flagged these traits as high risk, which can be a false positive. You can still install after reviewing the evidence; the risk is yours.',
  'detail.plugin.security.summary.unavailable':
    'Essential checks did not finish, so the package cannot be verified; you can still install after confirming.',
  'detail.plugin.security.summary.disabled':
    'The pre-install security check is off; this plugin will not be checked.',
  'detail.plugin.security.disabledHint': 'You can re-enable it in Settings → Security.',
  'detail.plugin.security.backToEdit': 'Back to edit',
  'detail.plugin.security.checkingButton': 'Checking…',
  'detail.plugin.security.acknowledge': 'Install anyway {version}',
  'detail.plugin.security.acknowledgeUpgrade': 'Upgrade anyway to {version}',
  'detail.plugin.security.details': 'View check details',
  'detail.plugin.security.partial': 'Some checks did not finish',
  'detail.plugin.security.privacy':
    'Checks run locally and never upload plugin code. Static checks reduce risk but cannot guarantee safety; plugins run with your permissions.',
  'detail.plugin.security.pnpmNote':
    "dsh's pnpm blocks dependency lifecycle scripts unless the profile's allowBuilds permits them.",
  'detail.plugin.security.fact.source': 'Source and publisher',
  'detail.plugin.security.fact.integrity': 'Package integrity',
  'detail.plugin.security.fact.scripts': 'Install scripts',
  'detail.plugin.security.fact.content': 'Code characteristics',
  'detail.plugin.security.fact.dependencies': 'Name and dependencies',
  'detail.plugin.security.fact.vulnerabilities': 'Known vulnerabilities',
  'detail.plugin.security.facts.none': 'None',
  'detail.plugin.security.facts.downloads': '{count} downloads in 30 days',
  'detail.plugin.security.facts.versions': '{count} versions',
  'detail.plugin.security.facts.size': '{size} / {files} files',
  'detail.plugin.security.facts.publisher': 'Publisher {name}',
  'detail.plugin.security.facts.capabilities':
    'Commands {spawn} · Network {network} · Dynamic eval {eval} · Sensitive reads {sensitive}',
  'detail.plugin.security.facts.scripts': 'Includes {names}',
  'detail.plugin.security.facts.deps': '{count} direct dependencies',
  'detail.plugin.security.facts.nonRegistry': ' · {count} non-registry dependencies',
  'detail.plugin.security.facts.native': ' · {count} native modules',
  'detail.plugin.security.level.pass': 'Pass',
  'detail.plugin.security.level.info': 'Info',
  'detail.plugin.security.level.warn': 'Attention',
  'detail.plugin.security.level.danger': 'High risk',
  'detail.plugin.security.level.blocked': 'Blocked',
  'detail.plugin.security.level.skip': 'Skipped',
  'detail.plugin.security.check.source': 'Source and publisher',
  'detail.plugin.security.check.integrity': 'Package integrity',
  'detail.plugin.security.check.reputation': 'Release history',
  'detail.plugin.security.check.name': 'Name and impersonation',
  'detail.plugin.security.check.scripts': 'Install scripts',
  'detail.plugin.security.check.content': 'Code content',
  'detail.plugin.security.check.dependencies': 'Dependencies',
  'detail.plugin.security.check.vulnerabilities': 'Known vulnerabilities',
  'detail.plugin.security.code.source.npm': 'npm registry',
  'detail.plugin.security.code.source.mirror': 'Via mirror',
  'detail.plugin.security.code.source.publisher.changed': 'Publisher changed',
  'detail.plugin.security.code.source.provenance.present': 'Build provenance available',
  'detail.plugin.security.code.source.provenance.lost': 'New version lost build provenance',
  'detail.plugin.security.code.source.no-repository': 'No repository declared',
  'detail.plugin.security.code.source.unavailable': 'Source information unavailable',
  'detail.plugin.security.code.source.github.pinned': 'GitHub commit pinned',
  'detail.plugin.security.code.source.github.unpinned':
    'GitHub commit not pinned; the default branch can change',
  'detail.plugin.security.code.source.local': 'Local path',
  'detail.plugin.security.code.source.deprecated': 'This version is deprecated',
  'detail.plugin.security.code.integrity.ok': 'sha512 verified',
  'detail.plugin.security.code.integrity.github': 'GitHub snapshot unpacked',
  'detail.plugin.security.code.integrity.local': 'Local files read',
  'detail.plugin.security.code.integrity.mismatch': 'Package hash does not match the registry',
  'detail.plugin.security.code.integrity.manifest-mismatch':
    'Package metadata does not match the registry',
  'detail.plugin.security.code.integrity.unavailable': 'Integrity check did not finish',
  'detail.plugin.security.code.tarball.unsafe-path': 'Package contains an unsafe path',
  'detail.plugin.security.code.tarball.manifest-missing': 'Package is missing package.json',
  'detail.plugin.security.code.reputation.established': 'Release history looks normal',
  'detail.plugin.security.code.reputation.new': 'Recently published package',
  'detail.plugin.security.code.reputation.low-downloads': 'Low download count',
  'detail.plugin.security.code.reputation.unknown':
    'New, low-download package without verifiable source',
  'detail.plugin.security.code.reputation.partial': 'Release history incomplete',
  'detail.plugin.security.code.name.ok': 'No impersonation detected',
  'detail.plugin.security.code.name.official-impersonation':
    'Name may impersonate an official package',
  'detail.plugin.security.code.name.similar-installed':
    'Name is similar to installed plugin {similar}',
  'detail.plugin.security.code.name.scope-similar':
    'Scope is similar to the scope of installed plugin {similar}',
  'detail.plugin.security.code.name.skipped': 'Name check skipped',
  'detail.plugin.security.code.scripts.none': 'No install scripts',
  'detail.plugin.security.code.scripts.present': 'Includes {count} install scripts',
  'detail.plugin.security.code.scripts.remote-fetch':
    'Install script downloads and executes remote code',
  'detail.plugin.security.code.scripts.skipped': 'Install script check skipped',
  'detail.plugin.security.code.content.clean': 'No high-risk code patterns found',
  'detail.plugin.security.code.content.capabilities':
    'Commands {spawn} · Network {network} · Dynamic eval {eval} · Sensitive reads {sensitive}',
  'detail.plugin.security.code.content.credential-exfil':
    'Possible credential access and exfiltration',
  'detail.plugin.security.code.content.dynamic-eval': 'Dynamic evaluation',
  'detail.plugin.security.code.content.exfil-domain':
    'Connects to a suspicious exfiltration domain',
  'detail.plugin.security.code.content.miner': 'Possible miner code',
  'detail.plugin.security.code.content.native-binary': 'Contains native binaries',
  'detail.plugin.security.code.content.obfuscated-eval': 'Executes obfuscated code dynamically',
  'detail.plugin.security.code.content.partial': 'Some files not scanned',
  'detail.plugin.security.code.content.sensitive-read': 'Reads sensitive paths',
  'detail.plugin.security.code.content.skipped': 'Content scan skipped',
  'detail.plugin.security.code.deps.registry-only': 'All dependencies come from a registry',
  'detail.plugin.security.code.deps.non-registry': 'Includes non-registry dependencies',
  'detail.plugin.security.code.deps.native': 'Includes native modules',
  'detail.plugin.security.code.dependencies.skipped': 'Dependency check skipped',
  'detail.plugin.security.code.vuln.none': 'No known vulnerabilities',
  'detail.plugin.security.code.vuln.known': '{count} known vulnerabilities found',
  'detail.plugin.security.code.vuln.malware': '{count} malware advisories matched',
  'detail.plugin.security.code.vuln.unavailable': 'Vulnerability lookup did not finish',
  'detail.plugin.security.code.vuln.skipped': 'Vulnerability check skipped',

  // —— Main process: IPC receipts ——
  'main.ipc.cancelled': 'Operation cancelled',

  // —— 主进程：插件更新与操作回执 ——
  'main.plugin.update.exactVersion': 'The update target must be an exact version',
  'main.plugin.update.previousUnknown':
    'The previous version or source cannot be confirmed, so replacement is unsafe; verify the installed plugin first',
  'main.plugin.update.noDowngrade': 'Plugins cannot be downgraded through the update action',
  'main.plugin.update.managedRequired':
    'The target dsh lacks the safe package operations API; update dsh before replacing plugins',
  'main.plugin.update.targetMismatch':
    'The target package name, version or bundle declaration does not match the installation plan; replacement was blocked',
  'main.plugin.update.compatibilityUnknown':
    'Compatibility with dsh cannot be verified; update the version metadata or dsh and try again',
  'main.plugin.update.compatibilityConfirm':
    'The target version is incompatible with dsh; explicitly confirm the risks for this exact version pair',
  'main.plugin.update.installedMismatch':
    'The installed package name, exact version or bundle differs from what was confirmed; enabling was refused',
  'main.plugin.update.installedIncompatible':
    'The installed package failed the dsh compatibility check; enabling was refused',
  'main.plugin.update.artifactMismatch':
    'The installation artifact differs from the confirmed security check; check and confirm again',
  'main.plugin.update.changedDuringPreparation':
    'The plugin changed during preparation; confirm the installation plan again',
  'main.plugin.phase.stopping': 'Stopping the Hub-managed instance',
  'main.plugin.phase.removing':
    'Removing the previous version while preserving its enabled state and recovery source',
  'main.plugin.phase.installing':
    'Installing the confirmed exact version; missing dependencies and builds may still take time',
  'main.plugin.phase.liveInstalling':
    'The running dsh is installing the plugin without stopping the instance',
  'main.plugin.phase.liveUpdating':
    'The running dsh is updating the target plugin without stopping the instance',
  'main.plugin.phase.liveApplying': 'dsh is saving and applying the enabled selection',
  'main.plugin.preflight.running': 'Checking the dependency tree before upgrading',
  'main.plugin.preflight.failed':
    'Pre-upgrade dependency preflight failed: {reason}. The current version was not changed.',
  'main.plugin.preflight.missingDepNpmjs':
    'Profile dependency {pkg}@{version} was not found on {registry}, unrelated to target plugin {target}. The current version was not changed. Fix: check whether that version is already published on npmjs (just published or unpublished), then retry. Full pnpm output was written to plugin-operations.<date>.log in the log directory.',
  'main.plugin.preflight.missingDepNpmmirror':
    'Profile dependency {pkg}@{version} was not found on {registry}, unrelated to target plugin {target}. The current version was not changed. Fix: the version may not be mirrored yet; switch the install source to npmjs in the upgrade confirmation dialog and retry. Full pnpm output was written to plugin-operations.<date>.log in the log directory.',
  'main.plugin.preflight.missingTargetNpmjs':
    '{target}@{version} is not available on {registry}. The current version was not changed. Fix: check whether that version is already published on npmjs (just published or unpublished), then retry. Full pnpm output was written to plugin-operations.<date>.log in the log directory.',
  'main.plugin.preflight.missingTargetNpmmirror':
    '{target}@{version} is not available on {registry}. The current version was not changed. Fix: double-check the version, or switch the install source to npmjs in the upgrade confirmation dialog and retry. Full pnpm output was written to plugin-operations.<date>.log in the log directory.',
  'main.plugin.preflight.supplyChainNpmjs':
    'Some dependencies on {registry} did not pass the supply-chain release-age check ({passed}/{total} entries). The current version was not changed. Fix: the dependencies may have just been published; retry later. Full pnpm output was written to plugin-operations.<date>.log in the log directory.',
  'main.plugin.preflight.supplyChainNpmmirror':
    'Some dependencies on {registry} did not pass the supply-chain release-age check ({passed}/{total} entries). The current version was not changed. Fix: the mirror metadata may lag behind; switch the install source to npmjs in the upgrade confirmation dialog and retry. Full pnpm output was written to plugin-operations.<date>.log in the log directory.',
  'main.plugin.preflight.network':
    'A network error occurred while fetching dependencies; the install source {registry} or another source may be involved. The current version was not changed. Fix: check your network or proxy and retry. Full pnpm output was written to plugin-operations.<date>.log in the log directory.',
  'main.dsh.systemInstallStarted': 'npm global install {package}@{version} ({prefix})',
  'main.dsh.systemInstallEntryMissing':
    'Global upgrade finished but the dsh entry was not found: {entry}',
  'main.plugin.live.resultUnknown':
    'The running plugin operation has an unknown result. Hub will not retry or stop the instance; check the dsh plugin state first.',
  'main.plugin.live.failed': 'The dsh plugin operation did not complete: {reason}',
  'main.plugin.live.unavailable':
    'The running dsh plugin interface is unavailable, unauthorized, or returned an unsupported response. Hub will not stop the instance or fall back to offline writes; use the dsh plugin page or check the dsh version.',
  'main.plugin.live.refreshFailed':
    'dsh confirmed the operation completed, but refreshing the state failed. Refresh the plugin list; do not repeat installation or update.',
  'main.plugin.live.selectionUnconfirmed':
    'dsh completed the package operation, but the state could not be refreshed, so Hub did not change the enabled selection. Refresh the list and check the enabled state; do not reinstall.',
  'main.plugin.live.pendingBuilds':
    'Approve these installation scripts explicitly in dsh plugin management: {names}',
  'main.plugin.live.restored': '; dsh completed the previous version restoration',
  'main.plugin.live.restoreFailed':
    '; dsh could not restore the previous version; verify the plugin state manually',
  'main.plugin.phase.validating':
    'Verifying the actual package name, version, bundle and compatibility',
  'main.plugin.phase.enableNextStart':
    'Saving the enabled selection; the new version loads on the next start',
  'main.plugin.phase.keepDisabled': 'Keeping the plugin disabled without starting it',
  'main.plugin.phase.restoring': 'Restoring the previous version, source and enabled state',
  'main.plugin.phase.undoInstall': 'Undoing the incomplete new installation',
  'main.plugin.update.restoreFailed':
    'The update and recovery both failed; verify the actual plugin state manually. Installation failure: {reason}; recovery failure: {restoreReason}',
  'main.plugin.update.restored':
    'The update failed; previous version {version} and its enabled state were restored: {reason}',
  'main.plugin.update.installUndone':
    'Installation failed; the new installation was undone: {reason}',
  'main.plugin.operation.interrupted':
    'The previous operation was interrupted and its actual result is unknown; verify the installed version before retrying',
  'main.plugin.operation.quarantined':
    'The previous plugin command result is still unknown; this profile cannot be changed yet',
  'main.plugin.operation.busy':
    'A plugin operation is running on this profile; wait for it to finish before retrying',
  'main.plugin.operation.targetConflict':
    'The same operation ID cannot be used for different plugin targets',
  'main.plugin.operation.alreadySubmitted':
    'This operation was already submitted; read its status instead of running it again',
  'main.plugin.operation.instanceConflict':
    'This operation ID is being used for another instance and cannot be submitted again',
  'main.plugin.operation.cancelledBeforeSwitch':
    'The plugin operation was cancelled before entering the switch phase',
  'main.plugin.queue.full':
    'The upgrade queue is full; wait or cancel pending items before retrying',
  'main.plugin.queue.duplicate': 'This plugin already has a pending or running upgrade',
  'main.plugin.queue.previewTimeout':
    'Timed out waiting for a safe preview window; preview again later',
  'main.plugin.queue.expired':
    'The upgrade confirmation expired or belongs to another instance; preview and confirm again',
  'main.plugin.queue.changed':
    'The upgrade confirmation changed; cancel the old item and preview and confirm again',
  'main.plugin.queue.failed':
    'The preceding upgrade failed; later items are paused until you verify the result and continue or cancel',
  'main.plugin.queue.waitTimeout':
    'Timed out waiting for another plugin operation to finish; later items are paused until you continue',
  'main.plugin.queue.shutdown':
    'Hub is shutting down; upgrades that have not started were cancelled',
  'main.plugin.queue.acknowledge':
    'Confirm this item’s security and version compatibility risks independently',
  'main.plugin.queue.previewCancelled': 'Upgrade preview cancelled',
  'main.plugin.queue.resumeRejected':
    'This queue still has an unconfirmed result and cannot continue',

  // —— 主进程：版本策略与运行态租约 ——
  'main.plugin.managerUnavailable': 'Plugin management is unavailable',
  'main.plugin.update.previousSourceUnknown':
    'The previous installation source cannot be confirmed; replacement was blocked to preserve recovery',
  'main.plugin.catalog.locked':
    'The plugin version is locked; unlock it before checking or updating',
  'main.plugin.catalog.busy':
    'A plugin operation is running on this profile; update checks are temporarily unavailable',
  'main.plugin.catalog.notInstalled': 'Plugin is not installed: {name}',
  'main.plugin.catalog.sourceManaged':
    'This plugin is not from an updatable npm source; its version is maintained at the original source',
  'main.plugin.catalog.changedDuringCheck':
    'The plugin changed during the check; check the version catalog again',
  'main.plugin.catalog.lockBusy':
    'A plugin operation is running on this profile; its version locks cannot be changed yet',
  'main.plugin.catalog.sourceNoLock':
    'This source does not use npm updates and does not need a version lock',
  'main.plugin.catalog.checking':
    'This plugin is being checked; wait for the current check to finish',
  'main.plugin.catalog.policyChanged': 'The plugin update policy changed; check again',
  'main.plugin.update.sourceIdentityUnknown':
    'The source package name is unconfirmed; direct installation into a profile with version-locked plugins is blocked. Verify the source or use a separate profile',
  'main.plugin.update.targetUnknown': 'The exact installation version cannot be determined',
  'main.plugin.phase.installingSource': 'Installing the confirmed source package',
  'main.plugin.update.sourceManagedRequired':
    'The target dsh lacks the safe package operations API; update dsh first',
  'main.plugin.phase.validatingSource': 'Verifying the installed source and bundle',
  'main.plugin.update.sourceResultUnknown':
    'The source installation result cannot be uniquely identified; verify the actual profile state',
  'main.plugin.update.enableRestoreManual':
    'The previous package is still installed but disabled; review its contents before enabling it again.',
  'main.plugin.update.sourceNoBundle':
    'The installed source package does not declare a bundle; enabling was refused',
  'main.plugin.phase.sourceKeepDisabled': 'Keeping the plugin disabled',
  'main.plugin.phase.sourceEnableNextStart':
    'Saving the enabled selection; it takes effect on the next start',
  'main.plugin.update.newerRequired':
    'The update target must be strictly newer than the confirmed installed version',
  'main.plugin.runtime.unknown':
    'Cannot verify the instance runtime state; plugin changes have been blocked',
  'main.plugin.runtime.contextChanged':
    'The instance configuration or dsh entry changed; confirm the plugin operation again',
  'main.plugin.runtime.sharedUnknown':
    'Shared-space exclusivity could not be verified; plugin changes have been blocked',
  'main.plugin.runtime.sharedBusy':
    'An external dsh instance is using shared space; stop external instances or use isolated space',
  'main.plugin.runtime.leaseBusy':
    'The instance is updating plugins; starting, taking over or upgrading its runtime is temporarily blocked',
  'main.plugin.runtime.startsPending':
    'Instance start tasks have not drained; plugin updates are blocked',
  'main.plugin.runtime.startCancelled': 'The instance start was cancelled',
  'main.plugin.runtime.exitingOrUpgrading':
    'The instance is exiting or upgrading its runtime; plugin updates are blocked',
  'main.plugin.runtime.externalOwned':
    'The externally managed dsh process belongs to the user; Hub cannot manage its plugin updates',
  'main.plugin.runtime.stopConfirmation':
    'Plugin updates require stopping the instance first; confirm and try again',
  'main.plugin.runtime.treeUnknownReopen':
    'The instance process tree exit cannot be confirmed; quit the remaining processes and reopen the application',
  'main.plugin.runtime.treeUnknown':
    'The instance process tree exit cannot be confirmed; plugin updates are blocked',
  'main.plugin.runtime.notStopped': 'The instance has not stopped; plugin updates are blocked',
  /** A rejected runtime lease: the sentence names one cause, the exact check goes to the main log. */
  'main.plugin.runtime.leaseRejected':
    'Cannot verify the instance runtime state ({reason}); plugin changes have been blocked',
  'main.plugin.lease.reason.notRunning': 'the instance has not reached the running state',
  'main.plugin.lease.reason.notReady': 'the runtime entry is not ready yet or is stopping',
  'main.plugin.lease.reason.external':
    'the instance was adopted by an external dsh, or Hub has no runtime entry to verify',
  'main.plugin.lease.reason.child':
    'the child process started for this run exited or cannot be confirmed',
  'main.plugin.lease.reason.entry':
    'the launch entry does not match the runtime evidence Hub recorded (wrapper or dsh version)',
  'main.plugin.lease.reason.versionMismatch':
    'the running dsh {running} differs from the currently resolved entry {entry}; restart the instance and retry',
  'main.plugin.lease.reason.busy':
    'the same profile still has a pending start, a runtime upgrade, or another running instance',
  'main.plugin.lease.reason.record': 'the instance record or profile ownership changed',
  'main.plugin.lease.reason.lease': 'the runtime lease was replaced',

  // —— 主进程：版本目录与安装资源验证 ——
  'main.plugin.catalog.invalidName':
    'The plugin package name is invalid; the version catalog cannot be read',
  'main.plugin.catalog.invalidInstalledVersion':
    'The installed version of plugin {name} is not a complete SemVer; the version catalog cannot be read',
  'main.plugin.catalog.readFailed':
    'Cannot read the version catalog for {name}; check the plugin source or network and try again',
  'main.plugin.artifact.responseTooLarge': 'The package response exceeds the size limit',
  'main.plugin.artifact.metadataParseFailed': 'Version metadata cannot be parsed',
  'main.plugin.artifact.fetchFailed':
    'Could not fetch {resource}: {reason}. Check the selected package source or network',
  'main.plugin.artifact.fetchMetadata': 'version metadata',
  'main.plugin.artifact.fetchTarball': 'the plugin package',
  'main.plugin.artifact.fetchNetwork': 'network connection failed',
  'main.plugin.artifact.fetchTimeout': 'request timed out',
  'main.plugin.artifact.fetchRedirect': 'the package source returned an untrusted redirect',
  'main.plugin.artifact.fetchHttp': 'the package source returned HTTP {status}',
  'main.plugin.artifact.fetchRead': 'response reading was interrupted',
  'main.plugin.artifact.cancelled': 'Plugin artifact preparation was cancelled',
  'main.plugin.artifact.invalidTarget':
    'Plugin artifacts require a valid package name and exact version',
  'main.plugin.artifact.metadataMismatch':
    'The version metadata package name or version does not match',
  'main.plugin.artifact.registryMismatch': 'The package must come from the selected HTTPS registry',
  'main.plugin.artifact.verificationFailed': 'Package verification failed',
  'main.plugin.artifact.unsafeRoot': 'The plugin artifact root directory is unsafe',
  'main.plugin.artifact.notOwned':
    'Refusing to clean up a plugin artifact directory not owned by this operation',
  'main.plugin.artifact.tooLarge': 'The package exceeds the size limit',
  'main.plugin.artifact.proofMissing': 'The package has no integrity proof',
  'main.plugin.artifact.proofTooLarge': 'The package integrity proof exceeds the limit',
  'main.plugin.artifact.proofInvalid': 'The package integrity proof is invalid',
  'main.plugin.artifact.integrityMismatch': 'The package integrity does not match',
  'main.plugin.artifact.unsafeStructure': 'The package contains an unsafe path or structure',
  'main.plugin.artifact.tooManyHeaders': 'The package tar header count exceeds the limit',
  'main.plugin.artifact.invalidHeader': 'The package tar header is invalid',
  'main.plugin.artifact.invalidLength': 'The package tar length is invalid',
  'main.plugin.artifact.invalidChecksum': 'The package tar checksum is invalid',
  'main.plugin.artifact.unsafeLink': 'The package contains an unsafe link',
  'main.plugin.artifact.pathTooLong': 'The package tar long path exceeds the limit',
  'main.plugin.artifact.invalidPax': 'The package pax structure is invalid',
  'main.plugin.artifact.unsafePaxOverride': 'The package pax structural override is unsafe',
  'main.plugin.artifact.truncated': 'The package tar is truncated',
  'main.plugin.artifact.invalidEndMarker': 'The package tar end marker is invalid',
  'main.plugin.artifact.identityMismatch': 'The package name or version does not match',
  'main.plugin.artifact.structureUnverifiable': 'The package structure cannot be verified',

  // —— 主进程：托管包操作协议 ——
  'main.plugin.managed.cancelledBeforeStart':
    'The plugin operation was cancelled before starting the command',
  'main.plugin.managed.previousUnknown':
    'The previous managed operation result for this profile is still unknown; further writes are blocked',
  'main.plugin.managed.cancellationUnknown':
    'The official package operation has not confirmed cancellation; the result is unknown and further profile writes are blocked',
  'main.plugin.managed.signalExit':
    'The managed command was terminated by {signal}; the plugin operation result is unknown',
  'main.plugin.managed.resultUnknown':
    'The managed plugin command result cannot be confirmed: {reason}',
  'main.plugin.managed.receiptMissing':
    'The managed plugin command has no valid completion receipt; its result is unknown: {reason}',
  'main.plugin.managed.failed': 'The managed plugin operation failed',
  'main.plugin.managed.failedReason': 'The managed plugin operation failed: {reason}',
  'main.plugin.managed.probeInvalid':
    'The target dsh did not return a valid capability probe receipt',
  'main.plugin.managed.receiptInvalid':
    'The managed plugin command completion receipt has an invalid shape; its result is unknown',
  'main.plugin.managed.exitStatusMissing':
    'The managed plugin command has no valid exit status; its result is unknown',
  'main.plugin.managed.cancelledAndFinished':
    'The plugin operation was cancelled and the official package operation has finished',
  'main.plugin.managed.exitFailed': 'The managed plugin operation failed (exit {code}): {reason}',
  'main.plugin.managed.noOutput': 'No diagnostic output',

  // —— Main process: runtime installer ——
  'main.runtime.pnpmMissing': 'The bundled pnpm installer is missing; reinstall Hub',
  'main.runtime.pnpmCancelled': 'pnpm was cancelled because the application is exiting',
  'main.runtime.pnpmTimeout': 'pnpm timed out after {milliseconds} ms and was terminated',
  'main.runtime.pnpmSignal': 'pnpm was terminated by signal {signal}',
  'main.runtime.pnpmShellDenied': 'pnpm cannot execute a Windows shell or .cmd/.bat entry',
  'main.runtime.invalidVersion': 'Invalid version: {version}',
  'main.runtime.pathSymlinkDenied': 'Private runtime paths cannot contain symbolic links',
  'main.runtime.pathOwnerMismatch': 'The private runtime path is not owned by the current user',
  'main.runtime.pendingBuildsInvalid': 'The dependency build approval list is invalid',
  'main.runtime.pendingRecoveryInvalid':
    'Pending dependency builds cannot be safely recovered; prepare the private runtime again',
  'main.runtime.packageIdentityMismatch':
    'The private runtime package identity does not match the target version',
  'main.runtime.pnpmUnavailable':
    'pnpm is unavailable on PATH and in common installation locations',
  'main.runtime.versionsFailed': 'Failed to read available versions: {reason}',
  'main.runtime.versionsResponseInvalid':
    'The registry returned an invalid available-version response',
  'main.runtime.distTagsResponseInvalid': 'The registry returned an invalid dist-tags response',
  'main.runtime.noVersions': 'The registry has no available dsh versions',
  'main.runtime.dependencyDownload': 'Downloading dependencies ({count}): {path}',
  'main.runtime.dependencyBuildFailed':
    'Installation of {packageName}@{version} failed: a dependency build script failed',
  'main.runtime.installFailed':
    'Installation of {packageName}@{version} failed (exit {code}): {reason}',
  'main.runtime.entryOutsidePrivate': 'The dsh entry is outside the private runtime directory',
  'main.runtime.manifestInvalid': 'The private runtime package.json is invalid',
  'main.runtime.rootScriptsDenied': 'Build scripts are not allowed in the private runtime root',
  'main.runtime.workspaceInvalid': 'The private runtime workspace configuration is invalid',
  'main.runtime.workspaceChanged': 'The private runtime workspace configuration has changed',
  'main.runtime.markerInvalid': 'The private runtime installation marker is invalid',
  'main.runtime.buildsDenied':
    'Installation of {packageName}@{version} failed: build scripts were not approved ({packages})',
  'main.runtime.buildsUnconfirmed':
    'Installation of {packageName}@{version} failed: dependency build completion could not be confirmed',
  'main.runtime.verifyInstall': 'Verifying the installation',
  'main.runtime.installComplete': 'Installation complete',
  'main.runtime.installing': 'Installing {packageName}@{version}',
  'main.runtime.markerChanged': 'The private runtime installation marker has changed',
  'main.runtime.profile.denied':
    'Hub cannot safely modify this profile with its bundled pnpm: {reason}. Back up and migrate it manually with its original installer; Hub will not automatically clean, purge, force or rebuild the existing profile store.',
  'main.runtime.profile.reason.metadataInvalid':
    'The installation metadata is not a verifiable regular file or exceeds the read limit',
  'main.runtime.profile.reason.metadataChanged':
    'The installation metadata changed during verification',
  'main.runtime.profile.reason.metadataChangedOrTooLarge':
    'The installation metadata changed during verification or exceeds the read limit',
  'main.runtime.profile.reason.metadataRootObject':
    'The installation metadata must be a root object',
  'main.runtime.profile.reason.metadataTooDeep': 'The installation metadata is nested too deeply',
  'main.runtime.profile.reason.metadataDuplicateFields':
    'The installation metadata contains duplicate fields',
  'main.runtime.profile.reason.metadataNestedFields':
    'The installation metadata contains nested compatibility fields',
  'main.runtime.profile.reason.yamlStructureUnsupported':
    'The YAML structure is unsupported; the installation layout cannot be confirmed',
  'main.runtime.profile.reason.yamlScalarUnsupported':
    'The YAML scalar is unsupported; the installation layout cannot be confirmed',
  'main.runtime.profile.reason.packageManagerUnconfirmed':
    'The existing packageManager is not a verified compatible pnpm 12 version',
  'main.runtime.profile.reason.layoutVersionUnconfirmed':
    'The existing layoutVersion is not the verified compatible version 5',
  'main.runtime.profile.reason.nodeLinkerUnconfirmed':
    'Compatibility of the existing nodeLinker cannot be confirmed',
  'main.runtime.profile.reason.storeVersionUnconfirmed':
    'The existing store version is not the verified compatible v11',
  'main.runtime.profile.reason.modulesTooMany':
    'The node_modules contents without installation metadata exceed the inspection limit',
  'main.runtime.profile.reason.modulesUnknownContent':
    'The node_modules directory without installation metadata contains unknown contents',
  'main.runtime.profile.reason.modulesNonHostLinks':
    'The node_modules directory without installation metadata contains contents other than Host links',
  'main.runtime.profile.reason.metadataMissingNonEmpty':
    'The existing node_modules directory has no installation metadata and is not empty',
  'main.runtime.profile.reason.scopeChangedOrEmpty':
    'A scope directory without installation metadata is empty or changed during verification',
  'main.runtime.profile.reason.modulesNotDirectory': 'node_modules is not a regular directory',
  'main.runtime.profile.reason.modulesChanged': 'node_modules changed during verification',
  'main.runtime.profile.reason.layoutUnreadable':
    'The existing installation layout could not be read or confirmed',

  // —— 设置：插件安全检查 ——
  'settings.security': 'Security',
  'settings.securityCheck': 'Check plugins before installation',
  'settings.securityCheckHint':
    'Checks source and publisher, package integrity, install scripts, code characteristics, name impersonation and known vulnerabilities. Risks require an explicit "install anyway"; integrity failures block installation.',
  'settings.securityCheckPrivacy': 'Checks run locally and never upload plugin code.'
} as const satisfies Record<keyof typeof ZH_MESSAGES, string>
