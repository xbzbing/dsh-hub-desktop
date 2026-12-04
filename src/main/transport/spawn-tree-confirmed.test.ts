import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  killProcessTreeAndWait,
  runTaskkillAndWait,
  type ConfirmedTreeKillDeps,
  type TaskkillExecutor,
  type SpawnedProcess
} from './spawn'

const command = vi.hoisted(() => ({ execFile: vi.fn<TaskkillExecutor>() }))

function child(pid: number | undefined = 4321) {
  const value = new EventEmitter() as unknown as SpawnedProcess & EventEmitter
  value.pid = pid
  value.stdout = null
  value.stderr = null
  value.kill = vi.fn(() => true)
  return value
}

function dependencies(overrides: Partial<ConfirmedTreeKillDeps> = {}): ConfirmedTreeKillDeps {
  return {
    platform: 'win32',
    taskkill: vi.fn(async () => true),
    waitForExit: vi.fn(async () => true),
    ...overrides
  }
}

beforeEach(() => {
  command.execFile.mockReset()
})

describe('Windows 可确认的进程树终止', () => {
  it('先监听退出，taskkill成功并且退出已确认才放行', async () => {
    const order: string[] = []
    const deps = dependencies({
      waitForExit: async () => {
        order.push('listen')
        return true
      },
      taskkill: async () => {
        order.push('kill')
        return true
      }
    })
    await expect(killProcessTreeAndWait(child(), 100, deps)).resolves.toBe(true)
    expect(order).toEqual(['listen', 'kill'])
  })

  it('taskkill还在运行时不提前完成', async () => {
    let finish!: (value: boolean) => void
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve
    })
    let settled = false
    const stopped = killProcessTreeAndWait(
      child(),
      100,
      dependencies({ taskkill: () => pending })
    ).then((value) => {
      settled = true
      return value
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    finish(true)
    await expect(stopped).resolves.toBe(true)
  })

  it.each([false, true])(
    '退出确认=%s，taskkill非零或超时都拒绝且不退化为只杀父进程',
    async (exited) => {
      const process = child()
      const deps = dependencies({ taskkill: async () => false, waitForExit: async () => exited })
      await expect(killProcessTreeAndWait(process, 100, deps)).resolves.toBe(false)
      expect(process.kill).not.toHaveBeenCalled()
    }
  )

  it('taskkill成功但子进程没有退出仍拒绝', async () => {
    await expect(
      killProcessTreeAndWait(child(), 100, dependencies({ waitForExit: async () => false }))
    ).resolves.toBe(false)
  })

  it('执行器抛错仍拒绝，不泄漏命令输出', async () => {
    await expect(
      killProcessTreeAndWait(
        child(),
        100,
        dependencies({
          taskkill: async () => {
            throw new Error('private output')
          }
        })
      )
    ).resolves.toBe(false)
  })

  it.each([undefined, 0, -1, 1.5, NaN])('PID=%s不执行命令', async (pid) => {
    const process = child()
    process.pid = pid
    const deps = dependencies()
    await expect(killProcessTreeAndWait(process, 100, deps)).resolves.toBe(false)
    expect(deps.taskkill).not.toHaveBeenCalled()
  })

  it('非Windows分支不执行taskkill', async () => {
    const deps = dependencies({ platform: 'darwin' })
    await expect(killProcessTreeAndWait(child(), 100, deps)).resolves.toBe(false)
    expect(deps.taskkill).not.toHaveBeenCalled()
  })

  it.each([0, -1, Infinity])('无效超时%s不执行命令', async (timeout) => {
    const deps = dependencies()
    await expect(killProcessTreeAndWait(child(), timeout, deps)).resolves.toBe(false)
    expect(deps.taskkill).not.toHaveBeenCalled()
  })

  it('默认Windows执行器固定argv、隐藏窗口、限定超时并等待回调', async () => {
    const processChild = child()
    command.execFile.mockImplementation((_file, _args, _options, callback) => {
      processChild.emit('exit', 0, 'SIGKILL')
      callback(null)
    })
    await expect(runTaskkillAndWait(processChild.pid!, 100, command.execFile)).resolves.toBe(true)
    expect(command.execFile).toHaveBeenCalledWith(
      expect.stringMatching(/\\System32\\taskkill\.exe$/),
      ['/PID', '4321', '/T', '/F'],
      { timeout: 100, windowsHide: true, maxBuffer: 64 * 1024 },
      expect.any(Function)
    )
  })

  it('默认Windows执行器非零退出不能用PID不存在当作成功', async () => {
    const processChild = child()
    command.execFile.mockImplementation((_file, _args, _options, callback) => {
      processChild.emit('exit', 0, 'SIGKILL')
      callback(Object.assign(new Error('PID not found'), { code: 128 }))
    })
    await expect(runTaskkillAndWait(processChild.pid!, 100, command.execFile)).resolves.toBe(false)
  })
})
