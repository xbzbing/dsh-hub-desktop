import type { ElectronApplication } from '@playwright/test'

/** 合成器不可用：隐藏窗口、无 Xvfb 合成器时 capturePage 会抛这类错误。 */
const CAPTURE_UNAVAILABLE = /UnknownVizError|Unable to capture screenshot|capturePage/i

/**
 * 按窗口 URL 片段截取一张 PNG，用于目验材料。
 *
 * `capturePage` 依赖合成器：窗口被隐藏或环境没有合成器时会抛 `UnknownVizError`。
 * 目验材料不是断言，此时重试几次后返回 null，由调用方跳过落盘；
 * 找不到窗口、或其它错误仍抛出——那说明窗口状态本身不对。
 */
export async function captureWindowPng(
  app: ElectronApplication,
  urlPart: string,
  attempts = 3
): Promise<Buffer | null> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const png = await app.evaluate(async ({ BrowserWindow }, part) => {
        const target = BrowserWindow.getAllWindows().find((window) =>
          window.webContents.getURL().includes(part)
        )
        if (!target) return null
        const image = await target.webContents.capturePage(undefined, { stayHidden: true })
        return image.toPNG()
      }, urlPart)
      if (png === null) throw new Error(`未找到 URL 含 ${urlPart} 的窗口`)
      return Buffer.from(png)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!CAPTURE_UNAVAILABLE.test(message)) throw error
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
  console.warn('[e2e] 截图跳过：', lastError instanceof Error ? lastError.message : lastError)
  return null
}
