import { app, BrowserWindow, shell, WebContentsView } from 'electron'
import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type {
  WorkspaceFindInput,
  WorkspaceFindRequest,
  WorkspaceFindResult,
  WorkspaceHotkeyEvent,
  WorkspaceViewBounds
} from '@shared/contracts'
import { redactUrl } from '@shared/redact'
import { focusDebug } from './shell/focus-debug'
import { installInstanceDownloadPolicy } from './instance-download'
import { installInstancePermissionPolicy } from './instance-permission'
import { prepareInstanceView } from './webview/cookie-import'
import { buildOpenViewPlan, type SessionCookie } from './webview/open-view-plan'
import { isAllowedInstanceNavigation, openExternalSafely } from './window-host-policy'
import { toWorkspaceHotkey } from './workspace-hotkey'
import {
  createRendererHealth,
  type RendererHealthEvent,
  type RendererHealthTarget
} from './shell/renderer-health'

/** 挂起样本保留数量；样本可能较大，只保留最近若干份。 */
const HANG_SAMPLE_KEEP = 20

/** 清理超量的挂起样本；失败不影响本次采样。 */
function pruneHangSamples(dir: string): void {
  try {
    const files = readdirSync(dir)
      .filter((name) => /^hang-.*\.txt$/.test(name))
      .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
    for (const file of files.slice(HANG_SAMPLE_KEEP)) unlinkSync(join(dir, file.name))
  } catch {
    // 样本清理失败不能影响页面本身。
  }
}

/**
 * 抓取一次挂起进程的线程样本。
 * 只在 macOS 可用；文件名含时间与 PID，写入 `<userData>/logs`，不包含页面内容。
 */
function captureHangSample(pid: number, instanceId: string): void {
  if (process.platform !== 'darwin') {
    console.warn(`[workspace-health] sample-skipped platform=${process.platform} pid=${pid}`)
    return
  }
  try {
    const dir = join(app.getPath('userData'), 'logs')
    mkdirSync(dir, { recursive: true })
    pruneHangSamples(dir)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = join(dir, `hang-${stamp}-${pid}.txt`)
    const child = spawn('sample', [String(pid), '5', '10', '-file', file], {
      stdio: 'ignore',
      detached: true
    })
    child.unref()
    console.warn(`[workspace-health] sample-started instance=${instanceId} pid=${pid} file=${file}`)
  } catch (error) {
    console.error('[workspace-health] 挂起样本启动失败：', error)
  }
}

/** 进程 CPU/内存快照；指标不可用时只返回 PID。 */
function describeProcess(pid: number | null): string {
  if (pid === null) return 'pid=unknown'
  try {
    const metric = app.getAppMetrics().find((item) => item.pid === pid)
    if (!metric) return `pid=${pid}`
    const cpu = metric.cpu.percentCPUUsage
    const memoryMB = Math.round(metric.memory.workingSetSize / 1024)
    return `pid=${pid} cpu=${Number.isFinite(cpu) ? cpu.toFixed(1) : 'unknown'}% mem=${memoryMB}MB`
  } catch {
    return `pid=${pid}`
  }
}

/** 把 Electron WebContents 适配成健康监测的最小接口。 */
function toHealthTarget(webContents: Electron.WebContents): RendererHealthTarget {
  const listen = (
    event: RendererHealthEvent,
    listener: (...args: unknown[]) => void,
    remove: boolean
  ): void => {
    if (event === 'render-process-gone') {
      const typed = listener as (
        event: Electron.Event,
        details: Electron.RenderProcessGoneDetails
      ) => void
      if (remove) webContents.removeListener(event, typed)
      else webContents.on(event, typed)
      return
    }
    const typed = listener as () => void
    if (event === 'unresponsive') {
      if (remove) webContents.removeListener('unresponsive', typed)
      else webContents.on('unresponsive', typed)
      return
    }
    if (remove) webContents.removeListener('responsive', typed)
    else webContents.on('responsive', typed)
  }

  return {
    probe: () => webContents.executeJavaScript('0'),
    isDestroyed: () => webContents.isDestroyed(),
    processId: () => {
      try {
        return webContents.getOSProcessId()
      } catch {
        return null
      }
    },
    on: (event, listener) => listen(event, listener, false),
    off: (event, listener) => listen(event, listener, true)
  }
}

export interface WorkspaceView {
  loadURL(url: string): Promise<void>
  webContents: {
    session: Electron.Session
    getURL(): string
    isDestroyed(): boolean
    reload(): void
    findInPage(
      text: string,
      options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }
    ): number
    stopFindInPage(action: 'clearSelection' | 'keepSelection' | 'activateSelection'): void
    on(
      event: 'will-redirect',
      listener: (_event: { preventDefault(): void }, url: string) => void
    ): void
  }
}

interface Entry {
  instanceId: string
  originUrl: string
  view: WebContentsView
  lastUsed: number
  /** 当前是否对用户可见；用于区分「首次显示」与后续布局变化。 */
  visible: boolean
}

export interface WorkspaceHost {
  prepare(instanceId: string, url: string): WorkspaceView
  /** 调整已缓存实例视图上限；超出的最久未使用非活动视图立即回收。 */
  setCacheLimit(limit: number): void
  setLocale(): void
  /**
   * 应用内容区边界。
   * @returns 是否落到一个活动视图上。false 表示当前没有活动视图（尚未 prepare 或被隐藏），
   * 调用方据此确认工作区是否真的可见——静默丢弃会让渲染层停在「已打开但没有内容」。
   */
  setBounds(bounds: WorkspaceViewBounds): boolean
  /**
   * 隐藏指定实例的视图，即使它不是当前活动视图；不销毁缓存。
   * 用于「打开已被后续隐藏取消」时清掉迟到的 prepare 结果。
   */
  hideInstance(instanceId: string): void
  reload(): void
  /**
   * 重新加载指定实例的工作区视图：先把最新会话 Cookie 写回该实例分区，
   * 再导航回视图最后一次准备加载的目标 URL。会话在远端重启后失效、用户重新
   * 登录成功时调用；只作用于该实例，不改变可见性与边界。
   * 未缓存视图时 no-op。
   */
  reloadSession(instanceId: string, sessionCookie: SessionCookie | null): Promise<void>
  hide(): void
  /**
   * 已缓存视图当前停在哪。只读，不改变可见性、边界或激活目标。
   * 未缓存或尚未导航完成时返回 null；调用方据此判断打开是否需要重新导航。
   */
  loadedUrl(instanceId: string): string | null
  /** 销毁某实例的原生工作区；运行时和认证状态由调用方保留。 */
  disconnect(instanceId: string): void
  close(instanceId: string): void
  closeAll(): void
  /** 将键盘焦点交还当前可见的工作区视图。由窗口重新激活时调用。 */
  focusActive(): void
  /** 在当前活动工作区内查找；调用方不能指定实例或 WebContents。 */
  findInPage(input: WorkspaceFindInput): void
  /** 停止活动工作区的页内查找并清除高亮。 */
  stopFind(): void
}

/**
 * Hosts an authenticated workspace in a main-process WebContentsView.
 * The renderer receives only visibility state and cannot access guest DOM, URLs, or cookies.
 */
export function createWorkspaceHost(
  getHubWindow: () => BrowserWindow | null,
  workspaceLocale: () => string = () => 'en-US',
  forwardHotkey: (event: WorkspaceHotkeyEvent) => void = () => undefined,
  forwardFindResult: (result: WorkspaceFindResult) => void = () => undefined,
  forwardFindRequest: (request: WorkspaceFindRequest) => void = () => undefined
): WorkspaceHost {
  const entries = new Map<string, Entry>()
  let activeId: string | null = null
  let cacheLimit = 3
  let useSequence = 0
  /** 当前 findInPage 的请求号；用于丢弃旧查询迟到的 found-in-page 结果。 */
  let findRequestId: number | null = null
  /** 面板是否处于查找态；查询被清空后仍为 true，使工作区持焦时的 Escape 仍能关面板。 */
  let findSessionActive = false
  const health = createRendererHealth({
    log: (line) => console.info(`[workspace-health] ${line}`),
    warn: (line) => console.warn(`[workspace-health] ${line}`),
    describeProcess,
    captureSample: captureHangSample
  })

  function touch(entry: Entry): void {
    useSequence += 1
    entry.lastUsed = useSequence
  }

  function trimCache(): void {
    while (entries.size > cacheLimit) {
      const oldest = [...entries.values()]
        .filter((entry) => entry.instanceId !== activeId)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0]
      if (!oldest) return
      close(oldest.instanceId)
    }
  }

  /** 清除某视图的查找高亮；无论视图是否仍存活都先结束查找会话。 */
  function stopFindIn(entry: Entry | undefined): void {
    findRequestId = null
    findSessionActive = false
    if (!entry || entry.view.webContents.isDestroyed()) return
    entry.view.webContents.stopFindInPage('clearSelection')
  }

  function findInPage(input: WorkspaceFindInput): void {
    if (activeId === null) return
    const entry = entries.get(activeId)
    if (!entry || entry.view.webContents.isDestroyed()) return
    findSessionActive = true
    if (input.query === '') {
      // 清空查询只撤销高亮，查找条仍开着；会话标记保留，工作区持焦时的 Escape 仍可关闭。
      findRequestId = null
      entry.view.webContents.stopFindInPage('clearSelection')
      return
    }
    findRequestId = entry.view.webContents.findInPage(input.query, {
      forward: input.forward,
      findNext: input.findNext
    })
  }

  function stopFind(): void {
    if (activeId === null) {
      findRequestId = null
      findSessionActive = false
      return
    }
    stopFindIn(entries.get(activeId))
  }

  function configureLocale(webContents: WebContentsView['webContents']): void {
    // dsh 在持久化设置同步前按 navigator.languages 初始化；使用 Hub 的显式语言偏好，
    // 避免系统语言与应用设置不一致时远程登录页回落为英文。
    const locale = workspaceLocale().toLowerCase().startsWith('zh')
      ? 'zh-CN,zh,en-US,en'
      : 'en-US,en,zh-CN,zh'
    webContents.session.setUserAgent(webContents.getUserAgent(), locale)
  }

  function configure(entry: Entry): void {
    const { webContents } = entry.view
    configureLocale(webContents)
    webContents.setWindowOpenHandler(({ url }) => {
      if (!url) return { action: 'deny' }
      // target="_blank" 链接:外部 URL 用系统浏览器打开,同 origin 拒绝
      if (isAllowedInstanceNavigation(url, entry.originUrl)) {
        return { action: 'deny' }
      }
      // 排查「DSH 丢焦点给浏览器」方向：工作区内 target="_blank" 外链会经系统浏览器
      // 打开并激活它，把前台让给浏览器。记录来源与脱敏 URL，供与 win.blur 对齐。
      focusDebug(
        `[workspace-host] openExternal source=workspace-target-blank url=${redactUrl(url)}`
      )
      openExternalSafely(url, shell.openExternal.bind(shell))
      return { action: 'deny' }
    })
    webContents.on('will-navigate', (event, url) => {
      if (!isAllowedInstanceNavigation(url, entry.originUrl)) event.preventDefault()
    })
    webContents.on('will-redirect', (event, url) => {
      if (!isAllowedInstanceNavigation(url, entry.originUrl)) event.preventDefault()
    })
    // 工作区视图持有键盘焦点时,主窗口收不到按键;会话切换所需的白名单输入
    // (⌘/Ctrl 与其数字组合)在此转发给 hub 渲染层,其余输入原样交回页面。
    // 页内查找不在此拦截:页面先拿到 ⌘/Ctrl+F,页面自行处理时 Chromium 视为已消费,
    // 应用菜单的同一快捷键不会触发;页面未处理时才回到主进程,由菜单打开 Hub 查找条。
    // 视图持焦时的 Escape 只能在此截获。
    webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape' && findSessionActive) {
        event.preventDefault()
        stopFind()
        forwardFindRequest({ action: 'close' })
        return
      }
      const hotkey = toWorkspaceHotkey(input, process.platform)
      if (hotkey) forwardHotkey(hotkey)
    })
    // 只转发当前活动视图、当前请求号的结果；快速输入时旧查询的迟到结果直接丢弃。
    webContents.on('found-in-page', (_event, result) => {
      if (entry.instanceId !== activeId) return
      if (findRequestId === null || result.requestId !== findRequestId) return
      forwardFindResult({
        requestId: result.requestId,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate
      })
    })
    // 排查前台抢焦点（vector B）：工作区 guest（dsh web / 插件）自身调用 focus()/
    // window.focus() 会让该 WebContentsView 获焦并把宿主窗口顶到前台。记录视图获焦，
    // 与 focusEntry 对齐——若 view.focus 不紧跟一次 focusEntry，则为 guest 自发获焦。
    webContents.on('focus', () => {
      const win = getHubWindow()
      focusDebug(
        `[workspace-host] view.webContents focus appFocused=${String(
          BrowserWindow.getFocusedWindow() !== null
        )} winFocused=${String(win !== null && !win.isDestroyed() ? win.isFocused() : null)}`
      )
    })
    // 权限策略与独立实例窗口共用 instance-permission.ts：放行剪贴板写入与纯音频
    // 采集（语音输入），其余一律拒绝；分离窗口复用同一分区 session，两处必须一致。
    installInstancePermissionPolicy(webContents.session)
    // 下载接管与独立实例窗口共用 instance-download.ts：落盘路径由主进程决定
    // （系统下载目录 + 清洗后的文件名），目录不可用时回落原生保存对话框。
    installInstanceDownloadPolicy(webContents.session, {
      language: () => (workspaceLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en')
    })
    // 页面的无响应事件与心跳由同一处监测：只有当前可见视图参与探针。
    health.register(entry.instanceId, toHealthTarget(webContents))
  }

  function prepare(instanceId: string, url: string): WorkspaceView {
    const win = getHubWindow()
    if (!win || win.isDestroyed()) throw new Error('工作区主窗口不可用')
    // 排查间歇性窗口抢焦点：记录一次工作区打开/复用的发起点与当时的窗口聚焦态。
    // 后台事件（实例 running 后自动打开、会话重探）触发的打开会在此暴露 winFocused=false。
    focusDebug(
      `[workspace-host] prepare winFocused=${String(win.isFocused())} appFocused=${String(
        BrowserWindow.getFocusedWindow() !== null
      )}`
    )
    // 换实例或重新准备同一工作区都会重建可见内容，旧页面的查找会话不再有效。
    if (activeId !== null) stopFindIn(entries.get(activeId))
    let entry = entries.get(instanceId)
    if (!entry) {
      entry = {
        instanceId,
        originUrl: url,
        lastUsed: 0,
        visible: false,
        view: new WebContentsView({
          webPreferences: {
            partition: `persist:inst-${instanceId}`,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webviewTag: false,
            spellcheck: false
          }
        })
      }
      configure(entry)
      // WebContentsView 在加入 contentView 后会以默认大小绘制；必须先收缩并隐藏，
      // 不能让远程登录页在首帧覆盖整个应用窗口。
      entry.view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      entry.view.setVisible(false)
      entries.set(instanceId, entry)
      win.contentView.addChildView(entry.view)
    } else {
      entry.originUrl = url
      configureLocale(entry.view.webContents)
    }
    touch(entry)
    // WebContentsView 的默认可见区域会覆盖整个窗口。不能复用上一个工作区的边界，
    // 因为侧栏状态和布局可能已经变化；先收缩并隐藏，等当前渲染周期回传右侧内容区边界。
    for (const candidate of entries.values()) {
      candidate.view.setVisible(false)
      candidate.visible = false
    }
    // 新目标是 prepare 之后才按边界显示；在此之前不跑心跳。
    health.clearTarget()
    entry.view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    activeId = instanceId
    trimCache()
    return {
      loadURL: (target) => entry.view.webContents.loadURL(target),
      webContents: entry.view.webContents
    }
  }

  /**
   * 把键盘焦点交给工作区。
   *
   * 只聚焦子视图，绝不调用 `win.focus()`：抢窗口焦点会打断 macOS 的应用激活，
   * 表现为「窗口点不到前台、输入落到下一层」。
   *
   * 仅当宿主窗口当前已聚焦时才聚焦子视图：应用处于后台时，`webContents.focus()`
   * 同样会把整个应用顶到前台、抢占其它应用（如如流）的焦点。后台事件（实例 running
   * 后自动打开、会话重探、窗口 focus 竞态）触发的聚焦据此跳过；待用户重新点回窗口，
   * `win.on('focus')` → `focusActive` 会补上视图焦点。
   */
  function focusEntry(entry: Entry, source: string): void {
    const win = getHubWindow()
    const winFocused = win !== null && !win.isDestroyed() ? win.isFocused() : false
    // 保留主要节点日志以便回归监测：抢焦点复发时会出现 winFocused=false 却 action=focus。
    focusDebug(
      `[workspace-host] focusEntry source=${source} winFocused=${String(winFocused)} appFocused=${String(
        BrowserWindow.getFocusedWindow() !== null
      )} action=${winFocused ? 'focus' : 'skip-bg'}`
    )
    if (!winFocused) return
    // 等本次布局提交完成后再转移键盘焦点，避免与窗口激活过程互相覆盖。
    // 关键：在 setImmediate 回调里**再次**校验窗口是否仍聚焦——同步校验到延迟执行
    // 之间用户可能已切到其它应用（win 已 blur），此时若仍 webContents.focus()，会把
    // 窗口抢回前台、夺走其它应用（如如流）的焦点。竞态期失焦则放弃本次聚焦。
    setImmediate(() => {
      if (entry.view.webContents.isDestroyed()) return
      const current = getHubWindow()
      if (!current || current.isDestroyed() || !current.isFocused()) {
        focusDebug(
          `[workspace-host] focusEntry deferred-skip source=${source} (blurred before setImmediate)`
        )
        return
      }
      entry.view.webContents.focus()
    })
  }

  function hide(): void {
    if (activeId === null) return
    const entry = entries.get(activeId)
    if (entry) {
      // 隐藏后查找高亮不可见；同时作废请求号，避免迟到结果推给已关闭的面板。
      stopFindIn(entry)
      // Renderer reload 会丢失 workspaceOpen；同时清零旧边界，避免原生视图覆盖恢复后的展开侧栏。
      entry.view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      entry.view.setVisible(false)
      entry.visible = false
    }
    health.clearTarget()
    activeId = null
    // 隐藏不会让 macOS 撤下该视图的键盘焦点;不交还的话按键继续落到不可见的
    // 工作区,宿主渲染层(浮层 Escape、Tab 圈闭)收不到任何输入。
    // 仅在窗口已聚焦时交还：应用在后台时 webContents.focus() 会把窗口顶到前台抢焦点。
    const win = getHubWindow()
    const winFocused = win !== null && !win.isDestroyed() ? win.isFocused() : false
    focusDebug(
      `[workspace-host] hide->webContents.focus winFocused=${String(winFocused)} appFocused=${String(
        BrowserWindow.getFocusedWindow() !== null
      )} action=${winFocused ? 'focus' : 'skip-bg'}`
    )
    if (winFocused && win) win.webContents.focus()
  }

  function disconnect(instanceId: string): void {
    close(instanceId)
  }

  function close(instanceId: string): void {
    const entry = entries.get(instanceId)
    if (!entry) return
    health.unregister(instanceId)
    if (entry.instanceId === activeId) stopFindIn(entry)
    const win = getHubWindow()
    if (win && !win.isDestroyed()) win.contentView.removeChildView(entry.view)
    entry.view.webContents.close()
    entry.visible = false
    entries.delete(instanceId)
    if (activeId === instanceId) activeId = null
  }

  function setCacheLimit(limit: number): void {
    cacheLimit = Math.max(1, Math.floor(limit))
    trimCache()
  }

  function setLocale(): void {
    for (const entry of entries.values()) {
      configureLocale(entry.view.webContents)
      entry.view.webContents.reload()
    }
  }

  function reload(): void {
    // 排查间歇性窗口抢焦点：会话静默重探成功后由主进程触发全量 reload，
    // 可能在应用处于后台时发生；记录以便与 focus 事件对齐时间线。
    focusDebug(
      `[workspace-host] reload count=${entries.size} appFocused=${String(
        BrowserWindow.getFocusedWindow() !== null
      )}`
    )
    for (const entry of entries.values()) entry.view.webContents.reload()
  }

  function reloadSession(instanceId: string, sessionCookie: SessionCookie | null): Promise<void> {
    const entry = entries.get(instanceId)
    if (!entry || entry.view.webContents.isDestroyed()) return Promise.resolve()
    // 排查间歇性窗口抢焦点：重新登录成功后由主进程触发，可能在应用后台时发生。
    focusDebug(
      `[workspace-host] reloadSession appFocused=${String(BrowserWindow.getFocusedWindow() !== null)}`
    )
    // originUrl 是主进程最后一次交给 prepare 的目标 URL（不等同于当前页：会话失效
    // 后视图可能已停在登录页），重新导航回它才能让工作区回到已登录页面。
    const plan = buildOpenViewPlan(entry.originUrl, sessionCookie)
    // 先注入（顺序纪律与 instance-view 一致），再导航；注入失败不阻断刷新，
    // 视图会经拦截层重新触发认证。
    const inject =
      plan.cookie !== null && plan.origin !== ''
        ? prepareInstanceView(
            entry.view.webContents.session.cookies,
            { origin: plan.origin, basePath: plan.basePath, cookie: plan.cookie },
            () => undefined
          )
        : Promise.resolve(false)
    return inject
      .then(() => entry.view.webContents.loadURL(plan.url))
      .catch((error: unknown) => {
        // 被更新导航取代（用户/其他流程已再次 loadURL）是常态，按调试记录；
        // 其余错误记录以保留排查线索。
        if ((error as { code?: unknown } | null)?.code === 'ERR_ABORTED') {
          console.debug('[workspace-host] 会话刷新被更新的导航取代（正常）:', redactUrl(plan.url))
          return
        }
        console.error('[workspace-host] 会话刷新工作区失败：', error)
      })
  }

  function loadedUrl(instanceId: string): string | null {
    const entry = entries.get(instanceId)
    if (!entry || entry.view.webContents.isDestroyed()) return null
    const url = entry.view.webContents.getURL()
    return url === '' ? null : url
  }

  function setBounds(bounds: WorkspaceViewBounds): boolean {
    if (activeId === null) return false
    const active = entries.get(activeId)
    if (!active) return false
    active.view.setBounds(bounds)
    const visible = bounds.width > 0 && bounds.height > 0
    active.view.setVisible(visible)
    // 只在「隐藏 → 显示」时接管焦点：后续每次布局变化都抢焦点会打断用户正在进行的输入。
    const becameVisible = visible && !active.visible
    active.visible = visible
    health.setVisible(active.instanceId, visible)
    if (becameVisible) focusEntry(active, 'setBounds:becameVisible')
    return true
  }

  function hideInstance(instanceId: string): void {
    // 活动视图走 hide()：它还要把键盘焦点交还宿主渲染层。
    if (activeId === instanceId) {
      hide()
      return
    }
    const entry = entries.get(instanceId)
    if (!entry) return
    // 非活动视图没有查找会话；stopFindIn 会重置全局的 findRequestId/findSessionActive，
    // 在这里调用会中断另一个实例正在进行的页内查找。
    entry.view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    entry.view.setVisible(false)
    entry.visible = false
  }

  function closeAll(): void {
    for (const instanceId of [...entries.keys()]) close(instanceId)
  }

  function focusActive(): void {
    if (activeId === null) return
    const entry = entries.get(activeId)
    if (entry && !entry.view.webContents.isDestroyed()) focusEntry(entry, 'focusActive')
  }

  return {
    prepare,
    setCacheLimit,
    setLocale,
    setBounds,
    hideInstance,
    reload,
    reloadSession,
    hide,
    loadedUrl,
    disconnect,
    close,
    closeAll,
    focusActive,
    findInPage,
    stopFind
  }
}
