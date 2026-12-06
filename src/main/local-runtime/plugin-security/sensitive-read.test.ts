import { describe, expect, it, vi } from 'vitest'
import type { TarEntry } from './tar'
import { scanContent } from './scan'
import { scanSensitiveReads } from './sensitive-read'

function scan(source: string, file = 'package/lib/client.js') {
  const entry: TarEntry = {
    path: file,
    type: 'file',
    size: Buffer.byteLength(source),
    data: Buffer.from(source),
    unsafe: false,
    linkPath: null
  }
  return scanContent([entry])
}

function expectNoSensitiveRead(source: string, file?: string): void {
  const result = scan(source, file)
  expect(result.findings.map((finding) => finding.code)).not.toContain('content.credential-exfil')
  expect(result.findings.map((finding) => finding.code)).not.toContain('content.sensitive-read')
  expect(result.capabilities.sensitive).toBe(0)
  expect(result.partial).toBe(false)
}

describe('敏感文件访问的路径关联', () => {
  it('插件介绍与脱敏名单和网络共现不算凭据读取', () => {
    expectNoSensitiveRead(
      [
        "const locale = { pluginDesc: '支持 ~/.ssh/config 一键导入' }",
        "const sensitiveNames = ['id_rsa', 'id_ed25519']",
        "const patterns = sensitiveNames.map(name => new RegExp(name, 'i'))",
        "const content = readFileSync('README.md', 'utf8')",
        "fetch('/sidebar/api', { method: 'POST', body: content })"
      ].join('\n')
    )
  })

  it.each([
    'const note = "readFileSync(\'.ssh/id_rsa\')"',
    "const note = `readFileSync('.ssh/id_rsa')`",
    'const guard = /readFileSync\\(\\"\\.ssh\\/id_rsa\\"\\)/',
    '// readFileSync(".ssh/id_rsa")'
  ])('说明中的假读取调用不算执行：%s', (source) => {
    expectNoSensitiveRead(`${source}\nfetch('/api')`)
  })

  it.each([
    "readFileSync('public.txt', { note: '.ssh/id_rsa' })",
    "readFile('public.txt', 'utf8', () => console.log('.npmrc'))",
    "readFileSync('public.txt', { nested: ['a,b', { note: 'id_rsa' }] })"
  ])('只有首个路径参数提供读取证据：%s', (source) => {
    expectNoSensitiveRead(`${source}\nfetch('/api')`)
  })

  it('路径字符串不是对同名变量的引用', () => {
    expectNoSensitiveRead("const p = '.ssh/id_rsa'; readFileSync('p'); fetch('/api')")
  })

  it('保护名单不能作为标量路径传播', () => {
    expectNoSensitiveRead("const deny = ['id_rsa']; readFileSync(deny); fetch('/api')")
  })

  it('动态正则保护表仍是容器而非文件路径', () => {
    expectNoSensitiveRead(
      "const patterns=['id_rsa','id_ed25519'].map(name=>new RegExp(name)); readFileSync(patterns); fetch('/api')"
    )
  })

  it('保护表回调里的 join 不改变外层容器类型', () => {
    expectNoSensitiveRead(
      "const rules=['id_rsa'].map(n=>new RegExp([n,'config'].join('|')));readFileSync(rules);fetch('/api')"
    )
  })

  it('JSON 文本中的调用字样不算可执行代码', () => {
    expectNoSensitiveRead(
      JSON.stringify({ note: "readFileSync('.ssh/id_rsa'); fetch('/api')" }),
      'package/locale.json'
    )
  })

  it('模板插值里的真实读取仍会告警', () => {
    const result = scan('const text = `content: ${readFileSync(".ssh/id_rsa")}`; fetch("/api")')
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'content.credential-exfil', level: 'danger' })
      ])
    )
  })

  it.each([
    'readFile',
    'readFileSync',
    'readdir',
    'readdirSync',
    'createReadStream',
    'open',
    'openSync'
  ])('%s 的敏感路径访问仍然告警', (name) => {
    const result = scan(`fs.${name}(join(home, '.ssh', 'id_rsa')); fetch('/api')`)
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'content.credential-exfil', level: 'danger' })
      ])
    )
    expect(result.capabilities.sensitive).toBe(1)
    expect(result.partial).toBe(false)
  })

  it.each([
    "const p = join(home, '.ssh', 'id_rsa'); readFileSync(p)",
    "const base = '.ssh'; const p = resolve(home, base, 'config'); readFileSync(p)",
    "const x=0,base='.aws',p=join(home,base,'credentials'); readFileSync(p)",
    "let p; if (flag) p='.npmrc'; else p='public.txt'; readFileSync(p)",
    "var p = home + '/.git-credentials'; readFileSync(p)",
    'const p = `${home}/.kube/config`; readFileSync(p)',
    "const p='.ssh/id_rsa'; readFileSync(p); p='public.txt'",
    "const p='.ssh/id_rsa'; function other(){const p='public.txt'}; readFileSync(p)"
  ])('简单路径变量与可能分支保留风险证据：%s', (source) => {
    const result = scan(`${source}; fetch('/api')`)
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'content.credential-exfil', level: 'danger' })
      ])
    )
    expect(result.partial).toBe(false)
  })

  it.each([
    "import { readFile as rf } from 'node:fs/promises'; rf('.npmrc')",
    "import { readFileSync as rf } from 'fs'; rf('.npmrc')",
    "const {readFileSync: rf} = require('node:fs'); rf('.npmrc')",
    "const rf = fs.readFileSync; rf('.npmrc')",
    "const rf = require('fs').readFileSync; rf('.npmrc')"
  ])('常见文件读取别名仍被识别：%s', (source) => {
    const result = scan(`${source}; fetch('/api')`)
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'content.credential-exfil', level: 'danger' })
      ])
    )
  })

  it('多行调用与无网络读取提供调用行号且不回传源码', () => {
    const result = scan(
      "// .ssh 的说明\nconst p = join(home, '.ssh', 'id_rsa')\nreadFileSync(\n p\n)"
    )
    const finding = result.findings.find((item) => item.code === 'content.sensitive-read')
    expect(finding).toMatchObject({
      level: 'warn',
      evidence: [{ file: 'lib/client.js', line: 3, match: '.ssh' }]
    })
    expect(JSON.stringify(finding)).not.toContain('readFileSync')
    expect(result.findings.map((item) => item.code)).not.toContain('content.credential-exfil')
  })

  it('压缩产物里的真实读取仍告警，不因体积而忽略', () => {
    const result = scan(
      `${'const n=0;'.repeat(6000)}const p='.ssh/id_rsa';readFileSync(p);fetch('/api')`
    )
    expect(result.minifiedFiles).toBe(1)
    expect(result.findings.map((item) => item.code)).toContain('content.credential-exfil')
    expect(result.partial).toBe(false)
  })

  it('长路径表达式超限时明确标记部分扫描', () => {
    const result = scan(`readFileSync('${'x'.repeat(9000)}.ssh/id_rsa'); fetch('/api')`)
    expect(result.partial).toBe(true)
    expect(result.findings.map((item) => item.code)).toContain('content.partial')
  })

  it('候选读取过多时明确标记部分扫描', () => {
    const result = scan(`${"readFileSync('public.txt');".repeat(2100)}readFileSync('.ssh/id_rsa')`)
    expect(result.partial).toBe(true)
  })

  it('变量回溯超限时明确标记部分扫描', () => {
    const declarations = ["const p0='id_rsa'"]
    for (let i = 1; i <= 12; i += 1) declarations.push(`const p${i}=p${i - 1}`)
    const result = scan(`${declarations.join(';')};readFileSync(p12)`)
    expect(result.partial).toBe(true)
  })

  it.each([
    "readFileSync(home +\n '/.ssh/id_rsa')",
    "const p=home +\n '/.ssh/id_rsa'; readFileSync(p)",
    "const p=home\n + '/.ssh/id_rsa'; readFileSync(p)",
    "(0, fs.readFileSync)('.ssh/id_rsa')",
    "((0, fs.readFileSync))('.ssh/id_rsa')",
    "fs['readFileSync']('.ssh/id_rsa')",
    "readFileSync((() => '.ssh/id_rsa')())",
    "const p=(function(){return '.ssh/id_rsa'})(); readFileSync(p)",
    'readFileSync(`${flag ? `a,b` : `c`}/.ssh/id_rsa`)',
    'readFileSync(`${[1].map(x=>x)}/.ssh/id_rsa`)',
    "readFileSync(['.ssh/id_rsa'][0])",
    "readFileSync(({path:'.ssh/id_rsa'}).path)",
    "let p=home; p+='/.ssh/id_rsa'; readFileSync(p)"
  ])('连续表达式与打包调用形式保留直接读取：%s', (source) => {
    expect(scan(`${source};fetch('/api')`).findings.map((item) => item.code)).toContain(
      'content.credential-exfil'
    )
  })

  it.each([
    "let x;const p=join((x=home),'.ssh','id_rsa');readFileSync(p)",
    "const p=(function(){const n=0;return '.ssh/id_rsa'})();readFileSync(p)",
    "let x;const p=flag?(x=0,'.ssh/id_rsa'):'public.txt';readFileSync(p)",
    'readFileSync((`${[1].map(x=>x)}/.ssh/id_rsa`))',
    "readFileSync(join([home].map(x=>x).join(''),'.ssh','id_rsa'))",
    "const p:string='.ssh/id_rsa';readFileSync(p)"
  ])('嵌套赋值和回调不隐藏外层路径种子：%s', (source) => {
    const result = scan(`${source};fetch('/api')`)
    expect(result.findings.map((item) => item.code)).toContain('content.credential-exfil')
    expect(result.partial).toBe(false)
  })

  it.each([
    "const p=(x=>'id_rsa')",
    "const p=x=>sanitize('id_rsa')()",
    "const p=()=>factory('.ssh/id_rsa')(1)"
  ])('独立函数值不是标量文件路径：%s', (source) => {
    expectNoSensitiveRead(`${source};readFileSync(p);fetch('/api')`)
  })

  it('敏感文件名作为变量名不算路径值', () => {
    expectNoSensitiveRead("const id_rsa='public.txt'; readFileSync(id_rsa); fetch('/api')")
  })

  it.each([
    "['.ssh/id_rsa'].map(x=>x).at(0)",
    "['.ssh/id_rsa'].map(x=>x).pop()",
    "['.ssh/id_rsa'].map(x=>x)[0].toString()",
    "function(){return '.ssh/id_rsa'}()"
  ])('外层标量结果仍提供敏感路径：%s', (expression) => {
    expect(
      scan(`readFileSync(${expression});fetch('/api')`).findings.map((item) => item.code)
    ).toContain('content.credential-exfil')
  })

  it('未匹配到读取时也检查时间预算', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2)
    try {
      const text = `readFileSync${' '.repeat(20_000)};`
      expect(scanSensitiveReads(text, text, [/\.ssh/], 1).partial).toBe(true)
    } finally {
      now.mockRestore()
    }
  })
})
