/**
 * 认证面板的状态归约。保持为纯函数，便于测试。
 *
 * 事件仅更新对应实例的面板；锁定时长会换算为绝对到期时刻，
 * 以便按当前时间派生倒计时。
 */
import type { AuthStateEvent, AuthStateSnapshot } from '@shared/contracts'

export interface AuthPanelTarget {
  id: string
  name: string
}

export interface AuthPanelModel {
  /** 面板指向的实例;null 表示面板关闭 */
  target: AuthPanelTarget | null
  state: AuthStateSnapshot | null
  /** 锁定到期时刻(epoch ms);null 表示未锁定 */
  lockUntil: number | null
  /**
   * 显式「重新登录」：已连接实例从详情页发起时为 true。
   * 期间探测/后台事件到达的 connected 不代表本次提交成功，归约不得关闭面板。
   */
  relogin: boolean
}

export const initialAuthPanelModel: AuthPanelModel = {
  target: null,
  state: null,
  lockUntil: null,
  relogin: false
}

/** 打开面板(详情页/浮层触发)。重新登录面板已打开时，后台探测/信号不得重置它。 */
export function openAuthPanel(model: AuthPanelModel, target: AuthPanelTarget): AuthPanelModel {
  if (model.target?.id === target.id && model.relogin) return model
  return {
    ...model,
    target,
    state: model.target?.id === target.id ? model.state : null,
    relogin: false
  }
}

/**
 * 打开显式「重新登录」面板：已连接但用户要求重新认证，不先探测，
 * 直接进入密码屏；探测/后台事件到达的 connected 不关闭面板，只有本次提交成功才关闭。
 */
export function startRelogin(model: AuthPanelModel, target: AuthPanelTarget): AuthPanelModel {
  if (model.target?.id === target.id && model.relogin) return model
  return {
    target,
    state: {
      phase: 'await-credentials',
      needsOnboarding: false,
      otpEnabled: false,
      lockedForMs: 0,
      message: null,
      lastErrorCode: null
    },
    lockUntil: null,
    relogin: true
  }
}

/** 本次提交的登录已成功：解除重新登录保护，让 connected 走正常关闭路径。 */
export function endRelogin(model: AuthPanelModel): AuthPanelModel {
  return model.relogin ? { ...model, relogin: false } : model
}

/** 关闭面板并清空锁定 */
export function closeAuthPanel(): AuthPanelModel {
  return initialAuthPanelModel
}

/**
 * 归约一次 `auth:state` 事件。
 * - 面板关闭 → 忽略(不因他人事件自动弹面板)
 * - 事件属于其它实例 → 忽略(串台防线)
 * - `connected` → 关闭面板(显式重新登录期间除外)
 */
export function applyAuthState(
  model: AuthPanelModel,
  event: AuthStateEvent,
  now: number = Date.now()
): AuthPanelModel {
  const target = model.target
  if (!target) return model
  if (event.instanceId !== target.id) return model

  if (event.state.phase === 'connected') {
    if (!model.relogin) return closeAuthPanel()
    // 已连接实例重登失败时主进程保留真实 connected 相位并带错误信息；
    // 面板保持打开并展示错误，后台探测得到的无错误 connected 仍不打断重登。
    if (event.state.message === null && event.state.lastErrorCode === null) return model
    return {
      target,
      state: event.state,
      lockUntil: event.state.lockedForMs > 0 ? now + event.state.lockedForMs : null,
      relogin: true
    }
  }

  return {
    target,
    state: event.state,
    lockUntil: event.state.lockedForMs > 0 ? now + event.state.lockedForMs : null,
    relogin: model.relogin
  }
}

/** 登录/探测返回的快照也走同一归约(便于统一锁定换算) */
export function applyAuthSnapshot(
  model: AuthPanelModel,
  instanceId: string,
  state: AuthStateSnapshot,
  now: number = Date.now()
): AuthPanelModel {
  return applyAuthState(model, { instanceId, state, at: new Date(now).toISOString() }, now)
}

/**
 * 登录成功后是否应自动重新打开该实例的工作区。
 *
 * 仅在「连接态跃迁」（上一相位不是 connected，本次变为 connected）且该实例工作区此前
 * 处于连接态时触发——用户从已打开的工作区返回详情来重新登录（远端重启后会话失效），
 * 登录成功即自动恢复工作区，省去再手动点一次「打开工作区」。
 * 排除条件：工作区已在前台、向导或设置页遮挡时不打开；首次从详情页登录
 * （工作区从未连接过）保持停留在详情页。
 */
export function shouldReopenWorkspace(params: {
  phase: AuthStateSnapshot['phase']
  previousPhase: AuthStateSnapshot['phase'] | undefined
  workspaceConnected: boolean
  workspaceOpen: boolean
  overlayBusy: boolean
}): boolean {
  return (
    params.phase === 'connected' &&
    params.previousPhase !== 'connected' &&
    params.workspaceConnected &&
    !params.workspaceOpen &&
    !params.overlayBusy
  )
}

/**
 * 显式重新登录成功后的落点：此前连接过工作区且不在前台时才自动重开，
 * 否则只刷新已缓存视图。
 */
export function shouldOpenWorkspaceAfterRelogin(params: {
  workspaceConnected: boolean
  workspaceOpen: boolean
  overlayBusy: boolean
}): boolean {
  return params.workspaceConnected && !params.workspaceOpen && !params.overlayBusy
}

/**
 * 清除锁定态。到期后即使探测失败也必须解除锁定，允许用户再次提交。
 */
export function clearLock(model: AuthPanelModel): AuthPanelModel {
  if (model.lockUntil === null) return model
  return { ...model, lockUntil: null }
}

/** 锁定剩余毫秒(按 deadline 派生,倒计时会走动) */
export function lockRemaining(model: AuthPanelModel, now: number = Date.now()): number {
  if (model.lockUntil === null) return 0
  return Math.max(0, model.lockUntil - now)
}

/** 锁定剩余秒数(向上取整,用于按钮/提示文案) */
export function lockSeconds(model: AuthPanelModel, now: number = Date.now()): number {
  return Math.ceil(lockRemaining(model, now) / 1000)
}
