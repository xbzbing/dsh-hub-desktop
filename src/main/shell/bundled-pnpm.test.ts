import { execFileSync } from 'node:child_process'
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync
} from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withBundledPnpmPath, withPnpmVersionPin } from './bundled-pnpm'

const roots: string[] = []
function workDir(): string {
  const base = resolve('hub-data')
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(realpathSync(base), 'e2e-bundled-pnpm-path-'))
  roots.push(root)
  return root
}

function nativeTestProgram(path: string): void {
  try {
    linkSync(process.execPath, path)
  } catch (error) {
    if (
      !['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')
    )
      throw error
    copyFileSync(process.execPath, path, constants.COPYFILE_FICLONE)
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    if (realpathSync(root) !== root) throw new Error(`Unsafe test cleanup: ${root}`)
    rmSync(root, { recursive: true, force: true })
  }
})

describe('withPnpmVersionPin', () => {
  it('pins pnpm 12 with pmOnFail ignore, not the removed legacy manage flag', () => {
    expect(withPnpmVersionPin({ PATH: '/native:/node', CUSTOM: 'yes' })).toEqual({
      PATH: '/native:/node',
      CUSTOM: 'yes',
      pnpm_config_pm_on_fail: 'ignore',
      PNPM_SHIM_BYPASS: '1'
    })
  })

  it('removes conflicting case variants before setting the native guard', () => {
    const env = withPnpmVersionPin({
      pnpm_config_pm_on_fail: 'download',
      PNPM_CONFIG_PM_ON_FAIL: 'error',
      PnPm_Config_Pm_On_Fail: 'warn',
      PNPM_SHIM_BYPASS: '0',
      pnpm_shim_bypass: '0',
      ELECTRON_RUN_AS_NODE: '1'
    })
    expect(env).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      pnpm_config_pm_on_fail: 'ignore',
      PNPM_SHIM_BYPASS: '1'
    })
  })
})

describe('withBundledPnpmPath', () => {
  it('prepends the native pnpm directory on Windows without reordering Node or carrier', () => {
    expect(withBundledPnpmPath('C:\\node;C:\\sys;C:\\carrier', 'C:\\native-pnpm', 'win32')).toBe(
      'C:\\native-pnpm;C:\\node;C:\\sys;C:\\carrier'
    )
  })

  it.each(['darwin', 'linux'] as const)(
    'prepends native pnpm on %s while keeping real Node first',
    (platform) => {
      expect(withBundledPnpmPath('/real-node:/usr/bin:/carrier', '/native-pnpm', platform)).toBe(
        '/native-pnpm:/real-node:/usr/bin:/carrier'
      )
    }
  )

  it('does not add duplicates or an empty PATH entry', () => {
    expect(withBundledPnpmPath('/real-node:/native-pnpm:/carrier', '/native-pnpm', 'linux')).toBe(
      '/native-pnpm:/real-node:/carrier'
    )
    expect(withBundledPnpmPath('', '/native-pnpm', 'linux')).toBe('/native-pnpm')
  })

  it('returns basePath unchanged when there is no bundled directory', () => {
    expect(withBundledPnpmPath('/node:/usr/bin', undefined, 'darwin')).toBe('/node:/usr/bin')
    expect(withBundledPnpmPath('/node:/usr/bin', '', 'win32')).toBe('/node:/usr/bin')
  })

  it('actually selects native pnpm and preserves a real Node ahead of the carrier', () => {
    const root = workDir()
    const nativeDir = join(root, 'native-pnpm')
    const realNodeDir = join(root, 'real-node')
    const carrierDir = join(root, 'carrier')
    for (const dir of [nativeDir, realNodeDir, carrierDir]) mkdirSync(dir)
    const extension = process.platform === 'win32' ? '.exe' : ''
    // Native test programs only inspect their environment; no installation or lifecycle scripts.
    const native = join(nativeDir, `pnpm${extension}`)
    const realNode = join(realNodeDir, `node${extension}`)
    nativeTestProgram(native)
    nativeTestProgram(realNode)
    nativeTestProgram(join(carrierDir, `node${extension}`))
    expect(existsSync(join(nativeDir, `node${extension}`))).toBe(false)
    const env = withPnpmVersionPin({
      ...process.env,
      PATH: withBundledPnpmPath([realNodeDir, carrierDir].join(delimiter), nativeDir),
      ELECTRON_RUN_AS_NODE: '1'
    })
    const options = { env, encoding: 'utf8' as const, windowsHide: true }
    const selectedNode = execFileSync('node', ['-p', 'process.execPath'], options).trim()
    const selectedPnpm = JSON.parse(
      execFileSync(
        'pnpm',
        [
          '-p',
          'JSON.stringify({executable:process.execPath,pin:process.env.pnpm_config_pm_on_fail})'
        ],
        options
      )
    )
    expect(realpathSync(selectedNode)).toBe(realpathSync(realNode))
    expect(realpathSync(selectedPnpm.executable)).toBe(realpathSync(native))
    expect(selectedPnpm.pin).toBe('ignore')
  })
})
