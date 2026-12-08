/**
 * 实例注册表、IPC 与共享契约的统一入口。
 *
 * 本模块不 import electron；主进程、preload、渲染进程和测试共享模型与 Zod schema。
 * 具体定义按领域拆在同目录的 contracts-*.ts，这里只做 re-export，对外 API 保持不变。
 */
import { z } from 'zod'
import { PLUGIN_REGISTRY_OPTIONS, type PluginRegistryOption } from './settings'
import type { AuthMode, Transport } from './contracts-instance'
import type { LocalLauncher } from './local-launch'

export * from './contracts-instance'
export * from './contracts-proxy'
export * from './contracts-ssh'
export * from './contracts-auth'
export { HOMEPAGE_URL, splitSshHostPort, type SshHostPortSplit } from './contracts-util'

// ===== HTTP 直连端点探测 =====

/**
 * 向导和详情页对「直连端点」做一次只读探测，
 * 返回认证模式判定结果供 UI 展示；不建立实例、不写注册表、不携带凭据。
 */
export const HTTP_IPC = {
  detect: 'http:detect'
} as const

export type DetectedAuthMode = 'gateway' | 'none' | 'browser-auth' | 'unreachable' | 'unknown'

export type GatewayEvidence = 'login-page' | 'api-401' | 'onboarding' | 'otp-page'

export interface HttpAuthDetection {
  mode: DetectedAuthMode
  gatewayEvidence: GatewayEvidence | null
  /** 面向用户/日志的一句话证据（不含凭据） */
  evidence: string
  /** 观测状态码（网络错误为 null） */
  status: number | null
  at: string
}

// ===== 列表视图 / IPC =====

export interface InstanceSummary {
  id: string
  name: string
  transport: Transport
  /** 本地实例是否复用用户的 ~/.dsh；仅在 local 时有意义。 */
  useDefaultSpace?: boolean
  /** 本机实例的数据目录（展示用，主进程按平台分隔符拼好）；仅在 local 时存在。 */
  localHome?: string
  authMode: AuthMode
  /** 展示用地址一次算好(避免渲染层为每行再发 get) */
  address: string
  /** 列表快照携带主进程已知的当前运行态，避免 renderer 重载后退回灰色 idle。 */
  runtimeStatus?: InstanceRuntimeStatus
  /**
   * 展示用 dsh 版本：运行中取主进程实时状态的版本，否则回落到本机实例注册表已固定的
   * `dshVersion`；用于 renderer 重载后版本不退回 `—`（'custom' 占位与空值不携带）。
   */
  version?: string
  updatedAt: string
}

/** 实例注册表 CRUD + 排序通道。 */
export const SPACE_IPC = {
  list: 'spaces:list',
  trash: 'spaces:trash'
} as const

export interface LocalSpaceSnapshot {
  id: string
  sizeBytes: number
  modifiedAt: string
  /** 关联的本地实例名称；未关联时为 null。 */
  instanceName: string | null
  /** 是否已被注册表中的本地实例占用。 */
  inUse: boolean
}

export const INSTANCE_IPC = {
  list: 'instances:list',
  get: 'instances:get',
  create: 'instances:create',
  update: 'instances:update',
  delete: 'instances:delete',
  /** 按给定 ID 列表重排实例顺序；ID 必须与当前注册表完全一致。 */
  reorder: 'instances:reorder',
  /** 在系统文件管理器中打开本机实例的数据目录（DSH_HOME）；路径由主进程按实例解析。 */
  openDirectory: 'instances:openDirectory',
  /** 在系统文件管理器中打开本机实例的日志目录；路径由主进程按实例解析。 */
  openLogDirectory: 'instances:openLogDirectory'
} as const

/** 本地运行时控制通道：start/stop 立即返回，进展由 `instance:status` 事件回推。 */
export const INSTANCE_RUNTIME_IPC = {
  start: 'instances:start',
  stop: 'instances:stop',
  /** 重启 hub 托管的本地 dsh 进程：先完全停止再按注册表配置重新拉起。 */
  restart: 'instances:restart',
  openView: 'instances:openView',
  /** 重新登录成功后刷新内嵌工作区：注入最新会话 Cookie 并导航回工作区 URL，取代会话失效前的旧页面。 */
  reloadView: 'instances:reloadView',
  /** 在系统默认浏览器中打开实例地址；URL 由主进程解析，本机实例的 token 不经渲染层。 */
  openInBrowser: 'instances:openInBrowser',
  /** 把本机实例的 BrowserAuth token 写入系统剪贴板；token 由主进程解析，不经渲染层。 */
  copyToken: 'instances:copyToken',
  updateViewBounds: 'instances:updateViewBounds',
  showTooltip: 'instances:showTooltip',
  hideTooltip: 'instances:hideTooltip',
  hideView: 'instances:hideView',
  /** 断开当前实例的内嵌工作区，只销毁 WebContentsView，不停止运行时或清除凭据。 */
  disconnectView: 'instances:disconnectView',
  /** 只读探测本机 dsh/dush/duush 启动器及版本，用于创建本机实例时的选择器。 */
  probeLocalDsh: 'instances:probeLocalDsh',
  /** 探测本机已运行的 dsh web 进程；返回 pid、端口和 patch 路径。 */
  scanExternal: 'instances:scanExternal',
  /** 接管外部 dsh 时提交 token 或完整 URL；主进程重新扫描 PID 并验证回环端口。 */
  adoptExternal: 'instances:adoptExternal'
} as const

/** dsh 版本管理通道：check 立即返回，upgrade 异步执行并经进度事件回推。 */
export const DSH_VERSION_IPC = {
  /** 检查本实例当前 dsh 版本与最新可用版本。 */
  check: 'dsh-version:check',
  /** 升级到最新版本；立即返回，进展由 `dsh:version-progress` 事件回推。 */
  upgrade: 'dsh-version:upgrade',
  /** 拉取版本目录（新建实例的版本下拉数据源）。 */
  list: 'dsh-version:list',
  /** 运行时确认请求（主→渲染）：下载与具体依赖脚本批准。 */
  confirmRequest: 'dsh-version:confirmRequest',
  /** 回复运行时确认（渲染→主）；accepted=false 即取消本次动作。 */
  confirmReply: 'dsh-version:confirmReply',
  /** 拉取待答确认快照：渲染层挂载时补拉，覆盖「事件早于订阅」的时序。 */
  confirmList: 'dsh-version:confirmList'
} as const

/**
 * 运行时二次确认请求（主→渲染）：需要用户拍板的破坏性/耗流量动作。
 * - `dsh-download`：hub 与 PATH 都没有可用 dsh，需下载后才能启动；`registry` 为
 *   生效镜像地址（空串 = 跟随安装器配置），对话框必须展示下载来源；
 * - `dsh-dependency-builds`：只批准主进程列出的依赖脚本；客户端仅回答同意或拒绝；
 * - `system-dsh-upgrade`：用系统 npm 原位升级 npm 全局安装的系统 dsh；`prefix` 是写入目标。
 */
export type RuntimeConfirmPromptPayload =
  | { requestId: string; kind: 'dsh-download'; version: string; registry: string }
  | {
      requestId: string
      kind: 'system-dsh-upgrade'
      latest: string
      current: string
      prefix: string
    }
  | {
      requestId: string
      kind: 'dsh-dependency-builds'
      version: string
      packages: readonly string[]
    }

/** 逐分支去掉 requestId（Omit 会把联合压成公共字段，不能直接用在联合上）。 */
type StripRequestId<T> = T extends { requestId: string } ? Omit<T, 'requestId'> : never
/** 待发送的确认请求：requestId 由 prompt broker 补发。 */
export type RuntimeConfirmRequest = StripRequestId<RuntimeConfirmPromptPayload>

/** dsh 版本目录（新建实例的版本下拉数据源）。 */
export interface DshVersionCatalog {
  /** 当前镜像 registry 上的全部可用版本，从新到旧。 */
  versions: string[]
  /** hub 已安装的运行时版本，从新到旧。 */
  installed: string[]
}

/** dsh 版本检查结果。 */
export interface DshVersionCheck {
  /** 当前实例使用的 dsh 版本（状态事件优先，其次注册表）；来源未知时为 null。 */
  current: string | null
  /** npm registry 上的最新可用版本（按版本比较取最大，含 rc/alpha 等预发布渠道）。 */
  latest: string
  /** 是否有可用更新；当前版本未知时按可升级即视为有更新。 */
  hasUpdate: boolean
  /** 是否允许执行升级；false 时 reason 给出原因。 */
  canUpgrade: boolean
  /**
   * 系统 dsh 的安装方式（仅当实例实际使用 PATH 上的系统 dsh 时给出）。
   * `npm-global` = npm 全局安装且系统 npm 可用，可由 Hub 原位升级；
   * `npm-global-no-npm` = 布局是 npm 全局安装，但找不到可用的系统 npm（不可代管，原因见 reason）；
   * `unmanaged` = 其它安装方式，交给原安装器。
   */
  systemInstall?: 'npm-global' | 'npm-global-no-npm' | 'unmanaged'
  /** npm 全局 prefix；`systemInstall === 'npm-global'` 时给出，供界面展示升级目标。 */
  systemPrefix?: string
  /**
   * 不可升级的原因代码：`runtime-external` = 外部接管的进程归用户所有；
   * `global-unmanaged` = 系统 dsh 不是 npm 全局安装，hub 不代管升级；
   * `global-npm-missing` = 系统 dsh 是 npm 全局安装，但找不到可用的系统 npm。
   */
  reason?: 'not-local' | 'runtime-external' | 'global-unmanaged' | 'global-npm-missing'
}

/** dsh 版本升级进度阶段。 */
export type DshVersionPhase = 'checking' | 'downloading' | 'installing' | 'done' | 'error'

/** dsh 版本升级进度事件载荷。 */
export interface DshVersionProgressEvent {
  instanceId: string
  phase: DshVersionPhase
  /** 当前阶段的补充说明（如 npm 下载的包路径与已下载包数）。 */
  detail?: string
  /** 目标版本；downloading 及之后的阶段携带。 */
  version?: string
  /** error 阶段的失败原因。 */
  error?: string
  /** 事件产生时间（ISO 8601）。 */
  at: string
}

/** 主进程 → 渲染进程的 dsh 版本升级进度事件。 */
export const DSH_VERSION_PROGRESS_EVENT = 'dsh:version-progress'

/** dsh 插件管理通道（仅本机实例；profile 与 DSH_HOME 由主进程按实例推导）。 */
export const PLUGIN_IPC = {
  /** 列出实例 profile 已装插件及其本地元数据。 */
  list: 'plugin:list',
  /** 检查某插件的最新版本与 dsh peer 兼容性（联网 view）。 */
  check: 'plugin:check',
  /** 列出比已装版本新的 npm 版本及各自的兼容性。 */
  listVersions: 'plugin:listVersions',
  /** 设置此实例中插件的版本锁定策略。 */
  setVersionLocked: 'plugin:setVersionLocked',
  /** 查询此实例的插件操作阶段。 */
  operations: 'plugin:operations',
  /** 取消尚未进入切换区的插件操作。 */
  cancelOperation: 'plugin:cancelOperation',
  /** 读取持久化的检查状态（可升级标记 + 在飞检查），渲染层挂载时恢复。 */
  checkState: 'plugin:checkState',
  /** 读取该实例 profile 的窗口状态（占用情况 + 操作窗口与全部窗口的取得次数）。 */
  profileWindow: 'plugin:profileWindow',
  /** 安装插件；spec 为 npm 名 / name@version / github: / file: 形态。 */
  install: 'plugin:install',
  /**
   * 安装前解析版本：npm 裸名按 registry 选出版本（不再用 dist-tag `latest` 直装），
   * 返回确认区所需的版本、来源、发布时间与 dsh 兼容信息。
   */
  resolveInstall: 'plugin:resolveInstall',
  /** 单个版本的更新内容与近 30 天下载量（安装确认与升级确认共用，懒加载）。 */
  packageInfo: 'plugin:packageInfo',
  /** 安装/升级前的安全检查：检查精确版本的来源、完整性、脚本与代码特征。 */
  securityCheck: 'plugin:securityCheck',
  /** 升级到指定版本（显式版本，非 latest；可从所选安装源取该版本）。 */
  upgrade: 'plugin:upgrade',
  /** 等待安全只读窗口，生成单项精确升级的主进程确认快照。 */
  previewUpgradeQueueApproval: 'plugin:previewUpgradeQueueApproval',
  /** 将独立确认的升级意图加入串行队列；返回接受回执而非完成结果。 */
  enqueueUpgrade: 'plugin:enqueueUpgrade',
  /** 普通失败暂停后重新预检剩余项，不重试失败项或解除隔离。 */
  resumeUpgradeQueue: 'plugin:resumeUpgradeQueue',
  /** 卸载插件。 */
  remove: 'plugin:remove',
  /** 启用/禁用插件（改 profile 加载清单，保留依赖）。 */
  setEnabled: 'plugin:setEnabled',
  /** 在系统默认浏览器打开插件的 npm / GitHub 链接（仅 https 且经域名白名单）。 */
  openExternal: 'plugin:openExternal'
} as const

/**
 * 插件安装 spec 校验：npm 包名（scoped/unscoped，可带 @version）、`github:owner/repo`
 * （可带 #ref）、`git+https://…`、`file:` 本地路径。长度封顶，拒绝空白与命令注入面。
 */
export const PLUGIN_SPEC_SCHEMA = z
  .string()
  .trim()
  .min(1, '插件标识不能为空')
  .max(512, '插件标识过长')
  .refine((value) => {
    if (/[\s;&|`$<>]/.test(value)) return false
    if (/^(github:|git\+https:\/\/|file:)/.test(value)) return true
    // npm 包名（可选 scope）+ 可选 @version。
    return /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.+-]+)?$/i.test(value)
  }, '插件标识形态非法（仅支持 npm 名 / name@version / github: / file:）')

/** dsh 插件名校验（scoped / unscoped npm 包名，不含版本）。 */
export const PLUGIN_NAME_SCHEMA = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i, '插件名形态非法')

/** 插件安装源档位校验（枚举；非法取值在 IPC 边界被拒，不会落到命令参数）。 */
export const PLUGIN_REGISTRY_SCHEMA = z.enum(PLUGIN_REGISTRY_OPTIONS)

/**
 * 解析与安装的可选参数：
 * - `enable`：安装后是否启用（缺省 true，与既有行为一致）；
 * - `registry`：安装源档位（缺省 npmmirror，由主进程映射为 URL）。
 */
export const PLUGIN_INSTALL_OPTIONS_SCHEMA = z.object({
  enable: z.boolean().optional(),
  registry: PLUGIN_REGISTRY_SCHEMA.optional(),
  /** 用户已查看安全检查结果并确认「仍要安装」；仅对 warn/unavailable 生效。 */
  securityAcknowledged: z.boolean().optional(),
  compatibilityAcknowledged: z.boolean().optional(),
  operationId: z.string().uuid().optional()
})

export type PluginInstallOptions = z.infer<typeof PLUGIN_INSTALL_OPTIONS_SCHEMA>

/**
 * 只带安装源档位的可选参数：解析安装版本与升级都用它。
 * 档位是枚举，URL 只在主进程映射（缺省 npmmirror）。
 */
export const PLUGIN_REGISTRY_OPTIONS_SCHEMA = z.object({
  registry: PLUGIN_REGISTRY_SCHEMA.optional()
})

export type PluginRegistryOptions = z.infer<typeof PLUGIN_REGISTRY_OPTIONS_SCHEMA>

/** 升级参数：安装源档位 + 安全检查确认。 */
export const PLUGIN_UPGRADE_OPTIONS_SCHEMA = z.object({
  registry: PLUGIN_REGISTRY_SCHEMA.optional(),
  securityAcknowledged: z.boolean().optional(),
  compatibilityAcknowledged: z.boolean().optional(),
  operationId: z.string().uuid().optional()
})

export type PluginUpgradeOptions = z.infer<typeof PLUGIN_UPGRADE_OPTIONS_SCHEMA>

export const PLUGIN_QUEUE_PREVIEW_OPTIONS_SCHEMA = z.object({
  registry: PLUGIN_REGISTRY_SCHEMA.optional(),
  /** 可通过 cancelOperation 取消尚在等待或准备的预览。 */
  requestId: z.string().uuid().optional()
})
export type PluginQueuePreviewOptions = z.infer<typeof PLUGIN_QUEUE_PREVIEW_OPTIONS_SCHEMA>

export const PLUGIN_ENQUEUE_UPGRADE_SCHEMA = z
  .object({
    approvalId: z.string().uuid(),
    operationId: z.string().uuid(),
    securityAcknowledged: z.boolean(),
    compatibilityAcknowledged: z.boolean()
  })
  .strict()
export type PluginEnqueueUpgradeInput = z.infer<typeof PLUGIN_ENQUEUE_UPGRADE_SCHEMA>

/** 卸载的操作标识用于关联回执，不授予额外操作权限。 */
export const PLUGIN_REMOVE_OPTIONS_SCHEMA = z.object({
  operationId: z.string().uuid().optional()
})

export type PluginRemoveOptions = z.infer<typeof PLUGIN_REMOVE_OPTIONS_SCHEMA>

/** 安全检查参数：安装源档位 + 是否绕过 10 分钟内存缓存重新检查。 */
export const PLUGIN_SECURITY_OPTIONS_SCHEMA = z.object({
  registry: PLUGIN_REGISTRY_SCHEMA.optional(),
  refresh: z.boolean().optional()
})

export type PluginSecurityOptions = z.infer<typeof PLUGIN_SECURITY_OPTIONS_SCHEMA>

/** 安装 spec 的种类；github/file 不联网解析版本，只展示来源。 */
export type PluginInstallKind = 'npm' | 'github' | 'file'

/** 目标版本的来源：用户显式指定 / 主进程按 registry 解析出的最新版 / 无版本（github、file）。 */
export type PluginVersionSource = 'requested' | 'resolved-latest' | 'none'

/**
 * 安装前解析出的计划：确认区据此渲染，安装时回传 `installSpec`。
 * 「用户看到什么就装什么」——installSpec 是所确认的对象，后续 registry 发新版不改变本次选择。
 */
export interface PluginInstallPlan {
  /** 实际交给安装的 spec：npm 恒为 `name@x.y.z`，github/file 原样。 */
  installSpec: string
  /** 用户输入（trim 后）；渲染层用它作废过期结果。 */
  input: string
  kind: PluginInstallKind
  /** npm 包名；github/file 为 null。 */
  packageName: string | null
  /** 目标版本；github/file 为 null。 */
  targetVersion: string | null
  /** registry 的 dist-tags.latest，仅作对照展示；取不到为 null。 */
  latestVersion: string | null
  versionSource: PluginVersionSource
  /** 目标版本发布时间（ISO）；取不到为 null。 */
  publishedAt: string | null
  /** 目标版本的 dsh 兼容范围（展示用）；未声明为 null。 */
  dshPeer: string | null
  /** 实际执行命令的 dsh 版本；未知为 null。 */
  dshVersion: string | null
  /** null = 无法判定（github/file 或 dsh 版本未知），界面不强制风险勾选。 */
  compatible: boolean | null
  /** 已装同名版本；未装为 null。 */
  installedVersion: string | null
}

/** npm 官方口径的最近 30 天下载量。 */
export interface PluginDownloads {
  count: number
  /** 统计区间起止（YYYY-MM-DD，含端点，与 npm 接口同形）。 */
  start: string
  end: string
}

/** 某个版本的更新内容。 */
export interface PluginReleaseNotes {
  /** 正文（纯文本）；null = 未找到。 */
  text: string | null
  source: 'github-release' | 'changelog' | 'none'
  /** 「打开发布页」目标；取不到仓库时为 null。 */
  pageUrl: string | null
  /** 正文超过上限被截断。 */
  truncated: boolean
}

/** 安装/升级确认区用的增强信息（更新内容 + 下载量）；取不到不算错误。 */
export interface PluginPackageInfo {
  /** 非 npm 来源或接口失败时为 null，界面显示占位符。 */
  downloads: PluginDownloads | null
  releaseNotes: PluginReleaseNotes
}

/**
 * 安全检查判定：pass 正常安装；warn 需「仍要安装」；blocked 分结构性失败（禁止安装）与
 * 启发式结论（需「仍要安装」，见 `securityHardBlocked`）；unavailable 需确认；disabled 设置关闭。
 */
export type PluginSecurityVerdict = 'pass' | 'warn' | 'blocked' | 'unavailable' | 'disabled'

/** 安全检查分组（渲染层按 id 组织分组文案）。 */
export type PluginSecurityCheckId =
  | 'source'
  | 'integrity'
  | 'reputation'
  | 'name'
  | 'scripts'
  | 'content'
  | 'dependencies'
  | 'vulnerabilities'

/** 单项检查等级：danger/blocked 判定为 blocked，是否为硬阻止取决于检查项，warn 允许「仍要安装」，info 只展示。 */
export type PluginSecurityLevel = 'pass' | 'info' | 'warn' | 'danger' | 'blocked' | 'skip'

/** 一项检查的结论；code + params 由渲染层映射为 zh/en 文案。 */
export interface PluginSecurityCheck {
  id: PluginSecurityCheckId
  level: PluginSecurityLevel
  /** 稳定 code（如 `scripts.present`），渲染层按 code + params 取 i18n。 */
  code: string
  params: Record<string, string | number | boolean | null>
  /** 关联的 finding code，用于展开详情。 */
  findingCodes: string[]
}

/** finding 的证据位置；只给文件/行号/规则标签，不回传源码片段。 */
export interface PluginSecurityEvidence {
  /** 包内相对路径；null = 无文件位置（元数据结论）。 */
  file: string | null
  /** 1-based 行号；null = 文件级。 */
  line: number | null
  /** 规则标签（如 child_process），不展示源码。 */
  match: string | null
}

/** 一条检查发现；同一规则命中多次合并到 count/evidence。 */
export interface PluginSecurityFinding {
  code: string
  level: 'info' | 'warn' | 'danger'
  count: number
  evidence: PluginSecurityEvidence[]
  /** advisory id / 规则引用（可选）。 */
  refs: string[]
}

/** 报告里的展示事实（确认区与详情共用）。 */
export interface PluginSecurityFacts {
  source: 'npm' | 'github' | 'file'
  registry: 'npmmirror' | 'npmjs' | null
  publisher: string | null
  maintainers: string[]
  /** 目标版本发布时间（ISO）；未知 null。 */
  publishedAt: string | null
  /** 首次发布时间（ISO）；未知 null。 */
  firstPublishedAt: string | null
  versionCount: number | null
  downloads30d: number | null
  repositoryUrl: string | null
  deprecated: string | null
  hasProvenance: boolean
  hasRegistrySignature: boolean
  unpackedSize: number | null
  fileCount: number | null
  directDependencies: number
  nonRegistryDependencies: string[]
  nativeModules: string[]
  installScripts: Array<{ name: string; command: string }>
}

/** 一次安全检查的完整报告。 */
export interface PluginSecurityReport {
  /** 被检查的精确 spec（npm 为 name@x.y.z）。 */
  spec: string
  verdict: PluginSecurityVerdict
  checkedAt: string
  durationMs: number
  /** npm: sha512-...；github: commit sha；file: null。 */
  fingerprint: string | null
  /** 关键检查（完整性/内容）是否完成；false 时 verdict 为 unavailable。 */
  essentialComplete: boolean
  /** 可选检查（下载量/GitHub/OSV 等）是否全部完成；false 时面板显示「部分检查未完成」。 */
  partial: boolean
  checks: PluginSecurityCheck[]
  findings: PluginSecurityFinding[]
  facts: PluginSecurityFacts
}

/** 插件安装源档位（对外再导出，渲染层只依赖契约）。 */
export type { PluginRegistryOption }

/** 解析出的已装插件信息（渲染层展示用；图标以 data-uri 内联）。 */
export interface PluginInfo {
  name: string
  version: string
  /** 繁忙时返回的最近稳定清单快照时刻；缺省表示本次读取。 */
  inventorySnapshotAt?: string
  /** 本地化标题（locale/<lang>.json 的 meta.title）；null 时渲染层回落包名。 */
  title: string | null
  description: string | null
  author: string | null
  license: string | null
  /**
   * npm 包页。只有从 npm registry 安装的插件才给出——本地 file:/link: 与 GitHub 安装
   * 无法确认包是否已发布，不展示可能是 404 的地址。
   */
  npmUrl: string | null
  /**
   * GitHub 地址。npm 安装取包清单声明的仓库；GitHub 安装取安装来源；本地安装取本地
   * 仓库的 GitHub remote（读不到时回落包清单）。
   */
  githubUrl: string | null
  /** 本地安装目录（file:/link: 安装源解析出的绝对路径）；null = 非本地安装或无法解析。 */
  installDir: string | null
  /** 图标 data-uri（MIME 按扩展名：SVG/PNG/JPEG/WebP）；null = 无图标、类型不支持或超过 256 KiB。 */
  iconDataUri: string | null
  /** 第三方运行时依赖名（不含 peer）。 */
  dependencies: string[]
  /**
   * 展示用的 dsh 兼容范围：主包 `@deepseek-ai/dsh` 已声明则取其范围，否则取各
   * `@deepseek-ai/dsh-*` 子包的（锁步）公共范围；null = 未声明任何 dsh peer。
   */
  dshPeer: string | null
  /** `engines.node` 范围；null = 未声明。 */
  nodeEngine: string | null
  /** 含 host 半（改动后需重启实例）。 */
  hasHostSide: boolean
  /** 含 client 半（改动后刷新页面即可）。 */
  hasClientSide: boolean
  /** 安装来源。 */
  installSource: 'npm' | 'github' | 'file' | 'unknown'
  /**
   * 是否参与 npm registry 的更新检查。只有从 npm 安装的插件才有可比的 registry 版本；
   * file:/link: 本地安装与 GitHub 安装由用户自行维护版本，不查 npm。
   */
  updateCheckable: boolean
  /**
   * 是否在 profile 加载清单（`dsh.profile.bundles`）里。
   * null = 该插件不由清单控制（无 host 半，随宿主 bundle 加载），无法单独禁用。
   */
  enabled: boolean | null
  /**
   * 已装版本的发布时间（ISO），来自检查时落盘的版本快照。
   * null = 尚无该版本的快照（未检查过，或 registry 未收录该版本）。
   */
  publishedAt: string | null
  /** 此实例的版本锁定策略；旧状态缺省为未锁定。 */
  versionLock?: PluginVersionLock | null
}

export interface PluginVersionLock {
  version: string
  lockedAt: string
}

export interface PluginVersion {
  version: string
  publishedAt: string | null
  tags: string[]
  prerelease: boolean
  deprecated: string | null
  bundle: boolean
  /** 无法准确判断时为 null，不能直接提交。 */
  compatible: boolean | null
  dshPeer: string | null
}

export interface PluginVersionCatalog {
  name: string
  current: string
  registry: PluginRegistryOption
  dshVersion: string
  versions: PluginVersion[]
  omitted: number
  recommended: string | null
  /** 已装版本的发布时间。 */
  publishedAt: string | null
}

export type PluginOperationPhase =
  | 'queued'
  | 'paused'
  | 'preparing'
  | 'stopping'
  | 'removing'
  | 'installing'
  | 'validating'
  | 'applying'
  | 'restoring'
  | 'done'
  | 'error'
  | 'cancelled'

export interface PluginQueuePauseReason {
  code: 'failure' | 'confirmation-changed' | 'quarantined' | 'shutdown'
  /** 已脱敏的说明；不包含连接凭据或执行路径。 */
  message: string
}

/** 主进程内存中的确认只在本次 Hub 运行中有效，不可用于跨重启重放。 */
export interface PluginUpgradeQueueApproval {
  approvalId: string
  expiresAt: string
  previewSource: 'fresh' | 'cached'
  /** 目标与已装清单的稳定快照时刻，不是缓存报告重新取数的时刻。 */
  baselineAt: string
  plan: PluginInstallPlan
  report: PluginSecurityReport
}

export interface PluginOperationSnapshot {
  operationId: string
  instanceId: string
  name: string
  kind: 'install' | 'upgrade' | 'remove'
  targetVersion: string | null
  phase: PluginOperationPhase
  canCancel: boolean
  detail: string | null
  error: string | null
  result: PluginMutationResult | null
  updatedAt: string
  /** 同 canonical profile 的待执行顺序；运行中与终态为 null。 */
  queuePosition?: number | null
  pauseReason?: PluginQueuePauseReason | null
}

/** 插件检查升级结果。 */
export interface PluginUpdateCheck {
  name: string
  current: string
  latest: string
  hasUpdate: boolean
  /** latest 的 dsh peer 是否满足实例实际运行的 dsh 版本（与安装闸同口径）。 */
  compatible: boolean
  /**
   * 展示用的 dsh 兼容范围：主包优先，否则取各 `@deepseek-ai/dsh-*` 子包的公共范围；
   * null = latest 未声明任何 dsh peer。兼容性判定仍覆盖全部子包，不止该展示值。
   */
  dshPeer: string | null
  /** 执行插件命令所用 dsh 的版本；null = 未知（无法判定兼容，一律置 compatible=false）。 */
  dshVersion: string | null
  /**
   * 已装版本（current）的发布时间（ISO），随检查结果一起返回。
   * null = registry 未收录该版本（本地 file: / GitHub 安装等）。
   */
  publishedAt: string | null
  /** 新目录；旧持久化结果只有摘要时缺省。 */
  catalog?: PluginVersionCatalog
}

/**
 * 插件改动结果。
 *
 * 运行中操作采用 dsh 官方 ChangeResult.application；离线操作只保存磁盘状态：
 * - `applied`：官方已确认生效，无需重启；
 * - `restart-required`：已保存，等待实例下次启动加载；
 * - `overridden`：被更高优先级配置覆盖，不能声称已生效或要求重启解决。
 */
export interface PluginMutationResult {
  hasHostSide: boolean
  application: 'applied' | 'restart-required' | 'overridden'
  /** 官方操作已完成，但后续只读状态刷新不可用；不表示需要重试写请求。 */
  refreshWarning?: string
}

/** 插件启用/禁用结果。 */
export interface PluginEnableResult {
  name: string
  enabled: boolean
  /** 与 dsh 的 ChangeResult.application 同口径（见 PluginMutationResult）。 */
  application: 'applied' | 'restart-required'
  /**
   * 启用时因插件与运行时 dsh 不兼容而授予的精确版本豁免（allow-version --accept-risk）：
   * 该「插件@版本」被允许运行在 dshVersion 上；null = 未授予（兼容 / 本次为禁用）。
   */
  exemptionGranted: { pluginVersion: string; dshVersion: string } | null
}

/**
 * 单个插件持久化的检查结果。
 *
 * `current` 记录本次检查时的已装版本：结果只对该版本有效，版本一旦变化
 * （hub 升级、手动安装/降级）即失效，渲染层据此丢弃陈旧记录，避免拿旧版本的
 * 候选信息当成本次结果（如已装 1.1.17 仍提示升级 1.1.15）。
 */
export interface PluginCheckRecord {
  /** 本次检查时的已装版本。 */
  current: string
  latest: string
  compatible: boolean
  dshPeer: string | null
  dshVersion: string | null
  catalog?: PluginVersionCatalog
}

/**
 * 插件检查状态快照：渲染层挂载时恢复「可升级标记」与「检查中…」。
 * 检查在后台跑到结束（切换界面不中止），持久化让标记跨页面与跨重启保留。
 */
/**
 * profile 写窗口状态。
 *
 * 窗口分两类：会改动 profile 或插件策略的**操作窗口**（安装 / 升级 / 卸载 / 启用禁用 / 版本锁定 /
 * 队列执行），以及**只读窗口**（确认区的元数据预览、队列预约）。两者都会让主进程拒绝期间的检查更新，
 * 因此各有一个取得次数；检查据此区分「被操作抢占」与「只是撞上只读占用」。
 */
export interface PluginProfileWindowState {
  /** 当前是否有任何窗口或预约占用该 profile。 */
  busy: boolean
  /** 窗口取得次数（含只读窗口与预约；单调递增）。 */
  epoch: number
  /** 当前是否有操作窗口占用该 profile。 */
  operationBusy: boolean
  /** 操作窗口取得次数（单调递增）。 */
  operationEpoch: number
}

export interface PluginCheckSnapshot {
  /** 上次完成检查的时刻（ISO）；null = 尚未检查过。 */
  lastCheckedAt: string | null
  updates: Record<string, PluginCheckRecord>
  /** 正在检查中的插件名。 */
  checking: string[]
  /** 最近一次「dsh 版本变更后核对」中被自动禁用的插件（供界面提示）。 */
  autoDisabled: PluginAutoDisabled[]
  versionLocks?: Record<string, PluginVersionLock>
}

/** 因与运行时 dsh 不兼容而被自动禁用的插件。 */
export interface PluginAutoDisabled {
  name: string
  /** 被禁用时的插件版本。 */
  version: string
  /** 判定不兼容时的 dsh 版本。 */
  dshVersion: string
}

export const WorkspaceViewBoundsSchema = z
  .object({
    x: z.number().int().min(0).max(10_000),
    y: z.number().int().min(0).max(10_000),
    width: z.number().int().min(0).max(20_000),
    height: z.number().int().min(0).max(20_000)
  })
  .strict()

export type WorkspaceViewBounds = z.infer<typeof WorkspaceViewBoundsSchema>

/**
 * 内容区边界的应用结果。
 * `applied=false` 表示主进程当前没有活动视图（尚未 prepare 或已被隐藏），
 * 渲染层不能据此认为工作区已经显示。
 */
export interface WorkspaceViewBoundsResult {
  applied: boolean
}

/** 收起侧栏的实例名称提示锚点（相对 Hub content view 的坐标）。 */
export const WorkspaceTooltipSchema = z
  .object({
    text: z.string().trim().min(1).max(200),
    x: z.number().int().min(0).max(20_000),
    y: z.number().int().min(0).max(20_000)
  })
  .strict()

export type WorkspaceTooltip = z.infer<typeof WorkspaceTooltipSchema>

/** 页内查找通道：只作用于当前活动工作区，不接受实例 ID 或任意 WebContents。 */
export const WORKSPACE_FIND_IPC = {
  find: 'workspace:find',
  stop: 'workspace:stopFind'
} as const

/** 主进程 → 渲染进程的页内查找结果（来自 WebContents.findInPage 的 found-in-page）。 */
export const WORKSPACE_FIND_RESULT_EVENT = 'dsh:workspace-find-result'

/** 主进程 → 渲染进程的查找面板开关请求（菜单、快捷键与工作区 Escape）。 */
export const WORKSPACE_FIND_REQUEST_EVENT = 'dsh:workspace-find-request'

export const WorkspaceFindInputSchema = z
  .object({
    query: z.string().max(200),
    forward: z.boolean(),
    findNext: z.boolean()
  })
  .strict()

export type WorkspaceFindInput = z.infer<typeof WorkspaceFindInputSchema>

export const WorkspaceFindStopSchema = z
  .object({
    /** 关闭面板时把键盘焦点交还工作区；清空输入导致的停止不抢焦点。 */
    focusView: z.boolean().optional()
  })
  .strict()

export type WorkspaceFindStopOptions = z.infer<typeof WorkspaceFindStopSchema>

export const WorkspaceFindRequestSchema = z.object({ action: z.enum(['open', 'close']) }).strict()

export type WorkspaceFindRequest = z.infer<typeof WorkspaceFindRequestSchema>

export interface WorkspaceFindResult {
  requestId: number
  /** 当前聚焦匹配的序号，从 1 开始；无匹配时为 0。 */
  activeMatchOrdinal: number
  matches: number
  finalUpdate: boolean
}

/**
 * 原生工作区转发给 hub 渲染层的快捷键事件。
 *
 * - `down` / `up`：会话切换所需的白名单输入——切换修饰键本身（macOS 为 ⌘/Meta，
 *   其余平台为 Alt）与其数字键 1-9；
 * - `cancel`：按住切换修饰键又按下了其他键（⌘W、⌘N 等组合）。只让侧栏的序号提示
 *   让位，按键本身既不转发也不拦截，仍由工作区页面处理；
 * - `reset`：Hub 窗口失焦、隐藏或重新聚焦。工作区视图持焦时渲染层收不到 window blur，
 *   按住态与序号角标在此清空，等下一次切换修饰键 keydown 重新开始。
 */
export type WorkspaceHotkeyEvent =
  | {
      phase: 'down' | 'up'
      /** 按下的键名：Meta / Alt 或数字键 */
      key: string
      /** 物理键位（MetaLeft / AltLeft / Digit1 等） */
      code: string
      /** 该瞬间 ⌘ 是否按住 */
      meta: boolean
      /** 该瞬间 Ctrl 是否按住 */
      ctrl: boolean
      /** 该瞬间 Alt 是否按住 */
      alt: boolean
    }
  | { phase: 'cancel' }
  | { phase: 'reset' }

/** 主进程 → 渲染进程的工作区快捷键转发与按住态重置事件。 */
export const WORKSPACE_HOTKEY_EVENT = 'dsh:workspace-hotkey'

export interface LocalLauncherSnapshot {
  launcher: LocalLauncher
  version: string
}

/** 本机已在运行的 dsh web(只读探测结果,供 UI 展示与「接管」) */
export interface ExternalDshWebSnapshot {
  pid: number
  /** 监听端口;null = 未能确定(无 --port 且 lsof 未给出) */
  port: number | null
  /** `--patch <file>` 取值(dush 形态);null = 未使用 patch */
  patch: string | null
  /** 原始命令行(已截断,仅供展示) */
  command: string
}

/** 主进程 → 渲染进程的状态推送通道（状态机推进的唯一来源） */
export const INSTANCE_STATUS_EVENT = 'instance:status'

export type InstanceRuntimeStatus = 'stopped' | 'starting' | 'installing' | 'running' | 'error'

export interface InstanceStatusEvent {
  id: string
  status: InstanceRuntimeStatus
  /** 工作区 URL；本地 BrowserAuth bearer URL 仅留在主进程，不会出现在此状态事件。 */
  url?: string
  /** 实际监听端口（以 dsh 打印的就绪 URL 为准，可能与预分配端口不同） */
  port?: number
  /** 本次启动使用的 dsh 运行时版本（解析后回填，供 UI 展示与注册表回写） */
  version?: string
  /** 本次启动的实际命令行（主进程 spawn 的命令与参数，供详情页展示与复制） */
  command?: string
  /** 运行时来源：hub 为应用隔离目录，path 为用户 PATH，external 为接管的本机进程。 */
  runtimeSource?: 'hub' | 'path' | 'external'
  /** 人读诊断信息（进度 / 失败归因） */
  detail?: string
  /** 事件时间（ISO） */
  at: string
}

export type IpcErrorCode = 'invalid-input' | 'not-found' | 'invalid-state' | 'io-error' | 'internal'

/**
 * IPC 统一响应信封：`code` 稳定可用于分支判断；`message` 是用户可见文案。
 * 普通文案由主进程生成、渲染层原样展示；已迁移到 @shared/i18n/messages 的校验
 * 错误以稳定 key 返回（如 `proxy.errPortMax`），渲染层本地化后再展示。
 */
export type IpcResult<T> =
  { ok: true; value: T } | { ok: false; code: IpcErrorCode; message: string }

/** 把 zod 校验问题折叠成一条封顶的纯文本（供 IPC 错误信封使用） */
export function formatZodIssues(error: z.ZodError, cap = 300): string {
  const parts = error.issues.map((issue) =>
    issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message
  )
  const joined = parts.join('; ')
  return joined.length > cap ? `${joined.slice(0, cap)}…` : joined
}
