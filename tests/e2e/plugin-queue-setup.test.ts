import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import ts from 'typescript'
import { pluginArtifactBytes, pluginArtifactIntegrity } from './plugins-artifacts-fixture'
import { E2E_DATA_ROOT } from './data-dir'
import { hasManagedPreparation } from './plugin-queue-setup'

const source = readFileSync('tests/e2e/plugin-upgrade-queue.spec.ts', 'utf8')
const parsed = ts.createSourceFile('queue.spec.ts', source, ts.ScriptTarget.Latest, true)
const DATA_DIR = join(process.cwd(), 'hub-data', 'e2e-queue-setup-guard')

function functionSource(name: string): string {
  const declaration = parsed.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name
  )
  expect(declaration, `Missing seeder: ${name}`).toBeDefined()
  return declaration!.getText(parsed)
}

function callbackSource(method: string, title?: string): string {
  const statement = parsed.statements.find((node) => {
    if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return false
    const call = node.expression
    return title === undefined
      ? call.expression.getText(parsed) === `test.${method}`
      : call.expression.getText(parsed) === 'test' &&
          ts.isStringLiteral(call.arguments[0]!) &&
          call.arguments[0].text === title
  })
  expect(statement, `Missing callback: ${title ?? method}`).toBeDefined()
  return statement!.getText(parsed)
}

function expectOrdered(text: string, fragments: string[]): void {
  let previous = -1
  for (const fragment of fragments) {
    const at = text.indexOf(fragment, previous + 1)
    expect(at, `Missing or out-of-order: ${fragment}`).toBeGreaterThan(previous)
    previous = at
  }
}

/** 执行真实播种函数，但所有读写只作用内存映射，不启动应用或碰文件系统。 */
async function seedInMemory(name: string, files: Map<string, string>): Promise<void> {
  const compiled = ts.transpileModule(functionSource(name), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  await runInNewContext(`${compiled}\n${name}()`, {
    DATA_DIR,
    instanceId: 'created-instance',
    join,
    createHash,
    pluginArtifactBytes,
    pluginArtifactIntegrity,
    FAKE_PLUGIN_MANIFEST: {
      version: '1.0.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } }
    },
    readFile: async (path: string) => {
      if (!files.has(path)) throw new Error(`Unexpected seeder read: ${path}`)
      return files.get(path)!
    },
    writeFile: async (path: string, value: string) => {
      expect(path.startsWith(`${DATA_DIR}${sep}`)).toBe(true)
      files.set(path, value)
    },
    mkdir: async (path: string) => {
      expect(path.startsWith(`${DATA_DIR}${sep}`)).toBe(true)
    }
  })
}

describe('upgrade queue setup and coverage', () => {
  it('waits for real store dispatch after the background dialog closes', () => {
    expectOrdered(functionSource('startDirect'), [
      "getByTestId('upgrade-confirm-background').click()",
      "getByTestId('upgrade-confirm-dialog')).toBeHidden()",
      '.poll(() => hasManagedPreparation(',
      'timeout: E2E_TIMEOUT.operation',
      '.toBe(true)'
    ])
  })

  it('loads the complete artifact map before its only setup launch and keeps real instance creation', () => {
    const setup = callbackSource('beforeEach')
    expectOrdered(setup, [
      'seedPluginFixture(DATA_DIR)',
      'await seedThirdPluginArtifacts()',
      'launchPluginApp(DATA_DIR',
      'settings.update({ pluginSecurityCheck: false })',
      'seedInstance(win, DATA_DIR)',
      'await seedThirdPluginProfile()',
      'await win.reload()',
      'await openDetail(win)',
      'for (const name of NAMES)',
      'plugin-check-${name}',
      'plugin-upgrade-${name}'
    ])
    expect(setup.match(/launchPluginApp\(/g)).toHaveLength(1)
    expect(setup.match(/await win\.reload\(\)/g)).toHaveLength(1)
    expect(setup).not.toContain('app.close()')
    expect(functionSource('seedThirdPluginArtifacts')).not.toContain('instanceId')
    expect(functionSource('seedThirdPluginProfile')).not.toContain('plugin-artifact-fixture.json')
  })

  it('preserves existing map entries and supplies valid exact artifacts for both registries', async () => {
    const path = join(DATA_DIR, 'plugin-artifact-fixture.json')
    const files = new Map([[path, JSON.stringify({ json: { existing: { value: 1 } }, bytes: {} })]])
    await seedInMemory('seedThirdPluginArtifacts', files)
    const artifacts = JSON.parse(files.get(path)!)
    expect(artifacts.json.existing).toEqual({ value: 1 })
    for (const registry of ['https://registry.npmjs.org', 'https://registry.npmmirror.com']) {
      for (const version of ['1.0.0', '1.1.0', '1.2.0']) {
        const tarball = `${registry}/third-plugin/-/third-plugin-${version}.tgz`
        const body = pluginArtifactBytes('third-plugin', version)
        expect(artifacts.json[`${registry}/third-plugin/${version}`]).toEqual({
          name: 'third-plugin',
          version,
          engines: { dsh: '>=0.1.7-rc.2' },
          dsh: { bundle: { patch: './cordis.patch.yml' } },
          dist: {
            tarball,
            integrity: pluginArtifactIntegrity('third-plugin', version),
            shasum: createHash('sha1').update(body).digest('hex')
          }
        })
        expect(Buffer.from(artifacts.bytes[tarball], 'base64')).toEqual(body)
      }
    }
    expect(Object.keys(artifacts.json)).toHaveLength(7)
    expect(Object.keys(artifacts.bytes)).toHaveLength(6)
  })

  it('adds the third installed plugin only to the newly created isolated profile', async () => {
    const profile = join(DATA_DIR, 'homes', 'created-instance', 'profiles', 'web')
    const path = join(profile, 'package.json')
    const files = new Map([
      [
        path,
        JSON.stringify({
          dependencies: { 'demo-plugin': '1.0.0', 'other-plugin': '1.0.0' },
          dsh: { profile: { bundles: ['demo-plugin', 'other-plugin'] } }
        })
      ]
    ])
    await seedInMemory('seedThirdPluginProfile', files)
    const manifest = JSON.parse(files.get(path)!)
    expect(manifest.dependencies).toEqual({
      'demo-plugin': '1.0.0',
      'other-plugin': '1.0.0',
      'third-plugin': '1.0.0'
    })
    expect(manifest.dsh.profile.bundles).toEqual(['demo-plugin', 'other-plugin', 'third-plugin'])
    expect(
      JSON.parse(files.get(join(profile, 'node_modules', 'third-plugin', 'package.json'))!)
    ).toEqual({
      name: 'third-plugin',
      version: '1.0.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } }
    })
    expect(files.size).toBe(2)
  })

  it('retains all six behavior cases and the deliberate close/reopen recovery', () => {
    const cases = parsed.statements.filter(
      (node) =>
        ts.isExpressionStatement(node) &&
        ts.isCallExpression(node.expression) &&
        node.expression.expression.getText(parsed) === 'test'
    )
    expect(cases).toHaveLength(6)
    expect(source).not.toMatch(/test\.(skip|fixme|only)|waitForTimeout|test\.setTimeout/)
    expect(source.match(/launchPluginApp\(/g)).toHaveLength(2)
    expect(source.match(/await app\.close\(\)/g)).toHaveLength(1)
    const restart = callbackSource('test', '正常退出 Hub 取消未开始项，重新打开不会自动重放队列')
    expectOrdered(restart, [
      "await enqueue('other-plugin')",
      "await enqueue('third-plugin')",
      'await app.close()',
      'readMutations(fixture.mutationLog)).toEqual([])',
      'launchPluginApp(DATA_DIR',
      "?.phase).toBe('cancelled')",
      "['queued', 'paused', 'preparing']"
    ])
  })

  it('keeps controlled release, FIFO, cancellation, failure pause/resume and single-submit guards', () => {
    expect(source).toContain('await setFixtureDelay(20_000, 60_000)')
    expect(source).toContain("join(DATA_DIR, 'plugin-delay.json')")
    expect(source.match(/await finishPreparationSoon\(\)/g)).toHaveLength(4)
    expectOrdered(callbackSource('afterEach'), [
      'await setFixtureDelay(0)',
      'finally',
      'await app?.close()',
      'await rm(DATA_DIR',
      'expect(rendererErrors).toEqual([])'
    ])
    for (const fragment of [
      '.toEqual([second.operationId, third.operationId])',
      "['add', 'third-plugin@1.1.0']",
      "managed).not.toContain('other-plugin@1.1.0')",
      "managed).not.toContain('third-plugin@1.1.0')",
      "item.phase === 'paused'",
      "getByTestId('plugin-queue-resume').click()",
      ".toHaveAttribute('aria-label', '确认安装')",
      "item.name === 'other-plugin')).toHaveLength(1)"
    ])
      expect(source).toContain(fragment)
  })

  it('keeps the desktop-width geometry, both themes and keyboard/tooltip accessibility checks', () => {
    expect(source).toContain('for (const width of [1600, 1100, 900])')
    expect(source).not.toContain('1600, 1100, 768')
    expect(source).toContain("['light', 'dark']")
    expect(source).toContain('expect(layout.overflow).toBe(false)')
    expect(source).toContain('headingHeight).toBeLessThanOrEqual(layout.headingLineHeight + 1)')
    expect(source).toContain("await win.keyboard.press('Escape')")
    expect(source).toContain("toHaveAttribute('aria-describedby'")
    expect(source).not.toContain('DSH_HUB_E2E_HIDDEN')
  })
})

describe('managed preparation evidence', () => {
  let root: string
  let logPath: string

  beforeEach(async () => {
    await mkdir(E2E_DATA_ROOT, { recursive: true })
    root = await mkdtemp(join(E2E_DATA_ROOT, 'e2e-queue-preparation-unit-'))
    logPath = join(root, 'plugin-managed.jsonl')
  })

  afterEach(async () => {
    if (!root.startsWith(join(E2E_DATA_ROOT, 'e2e-queue-preparation-unit-')))
      throw new Error('Refuse unowned preparation test cleanup')
    await rm(root, { recursive: true, force: true })
  })

  it('reports not ready until the child creates a real store record, without changing the log', async () => {
    expect(await hasManagedPreparation(logPath)).toBe(false)
    for (const text of ['', '\n', '{"command":"remove","args":["remove","demo-plugin"]}\n']) {
      await writeFile(logPath, text)
      expect(await hasManagedPreparation(logPath)).toBe(false)
      expect(await readFile(logPath, 'utf8')).toBe(text)
    }
    const dispatched =
      '{"command":"store","args":["store","add","file:fixture","--ignore-scripts"]}\n'
    await writeFile(logPath, dispatched)
    expect(await hasManagedPreparation(logPath)).toBe(true)
    expect(await readFile(logPath, 'utf8')).toBe(dispatched)
  })

  it('rejects malformed JSON even after an earlier valid store record', async () => {
    await writeFile(logPath, '{"command":"store","args":["store","add"]}\n{')
    await expect(hasManagedPreparation(logPath)).rejects.toBeInstanceOf(SyntaxError)
  })

  it('propagates non-ENOENT I/O failures instead of reporting readiness', async () => {
    await expect(hasManagedPreparation(root)).rejects.toBeInstanceOf(Error)
  })
})
