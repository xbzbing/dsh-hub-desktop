/** 插件操作绑定的实际运行实例；仅主进程使用，不经 IPC 暴露访问 URL。 */
interface PluginProfileLeaseBase {
  readonly profileDir: string
  /** 异步准备之后、每次调用运行中 Host 之前复核实例与实际 profile。 */
  assertCurrent(): Promise<void>
  release(): void
}

export type PluginProfileLease =
  | (PluginProfileLeaseBase & { readonly mode: 'offline' })
  | (PluginProfileLeaseBase & {
      readonly mode: 'live'
      readonly accessUrl: string
      readonly port: number
      readonly version: string
    })

/** 来源于已验证运行态租约的连接，不接受 renderer 提供 URL、端口或凭据。 */
export interface LivePluginConnection {
  readonly accessUrl: string
  readonly port: number
}
