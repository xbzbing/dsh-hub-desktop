import { describe, expect, it, vi } from 'vitest'
import { createExternalDshScanner } from './external-dsh'

describe('shared profile external host guard', () => {
  it('does not treat unavailable or empty process queries as exclusivity', async () => {
    for (const result of [
      { code: 1, stdout: '' },
      { code: 0, stdout: '' }
    ]) {
      const scanner = createExternalDshScanner({
        hubPid: 10,
        platform: 'darwin',
        run: vi.fn(async () => result)
      })
      await expect(scanner.hasUnmanagedWeb()).rejects.toThrow('exclusive shared profile')
    }
  })
  it('ignores owned descendants but detects an external web host before listening', async () => {
    const owned =
      '10 1 electron app\n11 10 node /tmp/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web --port 3080\n'
    const run = vi.fn(async () => ({ code: 0, stdout: owned }))
    const scanner = createExternalDshScanner({ hubPid: 10, platform: 'darwin', run })
    expect(await scanner.hasUnmanagedWeb()).toBe(false)
    run.mockResolvedValueOnce({
      code: 0,
      stdout: `${owned}12 1 node /tmp/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web --port 3081\n`
    })
    expect(await scanner.hasUnmanagedWeb()).toBe(true)
    expect(run).not.toHaveBeenCalledWith('lsof', expect.anything())
  })
})
