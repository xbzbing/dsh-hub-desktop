import { InstanceStoreError } from '../registry/instance-store'
import { pluginMessage } from './plugin-messages'

export class PluginQueueConfirmationChangedError extends InstanceStoreError {
  constructor() {
    super('invalid-state', pluginMessage('main.plugin.queue.changed'))
  }
}

/** 已确认结束，但恢复失败仍需人工核验，不能当作可自动继续的普通错误。 */
export class PluginUpdateRecoveryError extends InstanceStoreError {
  constructor(message: string) {
    super('invalid-state', message)
  }
}
