/** 文件访问路径的词法关联；不执行源码，也不证明网络发送的数据流。 */
interface SensitiveRead {
  index: number
  match: string
}

interface Expression {
  start: number
  end: number
  partial: boolean
}

const READ_NAMES = 'readFile|readFileSync|readdir|readdirSync|createReadStream|open|openSync'
const MAX_EXPRESSION = 8192
const MAX_READS = 2000
const MAX_ASSIGNMENTS = 20_000
const MAX_CANDIDATES = 20
const MAX_DEPTH = 8
const MAX_REFERENCES = 64
const CLOSING: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' }

/** 跳过字面量或配对括号；模板插值里的嵌套模板同样处理。 */
function spanEnd(
  text: string,
  start: number,
  limit: number,
  depth = 0
): { end: number; complete: boolean } {
  if (depth >= 32) return { end: limit, complete: false }
  const first = text[start] as string
  const quoted = first === '"' || first === "'" || first === '`'
  const close = quoted ? first : CLOSING[first]
  let index = start + 1
  while (index < limit) {
    const char = text[index] as string
    if (quoted && char === '\\') {
      index += 2
      continue
    }
    if (char === close) return { end: index + 1, complete: true }
    if (first === '`' && char === '$' && text[index + 1] === '{') {
      const nested = spanEnd(text, index + 1, limit, depth + 1)
      if (!nested.complete) return nested
      index = nested.end
      continue
    }
    if (!quoted && /["'`([{]/.test(char)) {
      const nested = spanEnd(text, index, limit, depth + 1)
      if (!nested.complete) return nested
      index = nested.end
      continue
    }
    index += 1
  }
  return { end: limit, complete: false }
}

/** 首个表达式到同层分隔符为止，字符串与嵌套参数里的逗号不作为边界。 */
function expressionAt(text: string, start: number, allowEnd = false): Expression {
  while (start < text.length && /\s/.test(text[start] as string)) start += 1
  const limit = Math.min(text.length, start + MAX_EXPRESSION)
  const stack: string[] = []
  let index = start
  while (index < limit) {
    const char = text[index] as string
    if (char === '"' || char === "'" || char === '`') {
      const literal = spanEnd(text, index, limit)
      if (!literal.complete) return { start, end: limit, partial: true }
      index = literal.end
      continue
    }
    if (stack.length === 0 && /[,;)\]}]/.test(char)) break
    if (stack.length === 0 && allowEnd && (char === '\n' || char === '\r')) {
      const previous = text.slice(start, index).trimEnd().slice(-1)
      const next = text.slice(index + 1, limit).trimStart()[0] ?? ''
      if (!/[+\-*/%&|^?:.=]/.test(previous) && !/[+\-*/%&|^?:.([]/.test(next)) break
    }
    if (char === '(') stack.push(')')
    else if (char === '[') stack.push(']')
    else if (char === '{') stack.push('}')
    else if (char === stack[stack.length - 1]) stack.pop()
    index += 1
  }
  return {
    start,
    end: Math.min(index, limit),
    partial: index >= limit && (!allowEnd || limit < text.length || stack.length > 0)
  }
}

function pathLike(text: string, code: string): boolean {
  let start = text.search(/\S/)
  if (start < 0) return false
  let end = text.trimEnd().length
  while (text[start] === '(') {
    const enclosing = spanEnd(text, start, end)
    if (!enclosing.complete || enclosing.end !== end) break
    start += 1
    end -= 1
    while (/\s/.test(text[start] ?? '') && start < end) start += 1
    while (/\s/.test(text[end - 1] ?? '') && end > start) end -= 1
  }
  const value = text.slice(start, end)
  if (value.startsWith('[') || value.startsWith('{')) {
    // 独立保护名单不是路径；容器的成员/下标投影可能得到标量路径。
    return !containerResult(value)
  }
  if (/^(?:\/|new\s+RegExp\b)/.test(value)) return false
  // 只排除顶层箭头函数值，路径构造中的回调或模板插值不是函数值。
  let nesting = 0
  for (let index = start; index < end; index += 1) {
    const char = code[index] as string
    if ('([{'.includes(char)) nesting += 1
    else if (')]}'.includes(char)) nesting -= 1
    else if (nesting === 0 && char === '=' && code[index + 1] === '>') return false
  }
  return !/^(?:async\s+)?function\b/.test(value) || invokedFunction(text)
}

function invokedFunction(text: string): boolean {
  return /(?:=>|\bfunction\b)/.test(text) && /[})]\s*\([^)]*\)\s*$/.test(text)
}

/** 只看外层成员链的结果类型，回调和字符串中的成员调用不参与判断。 */
function containerResult(text: string): boolean {
  let index = spanEnd(text, 0, text.length).end
  let array = text[0] === '['
  let container = true
  while (index < text.length) {
    while (/\s/.test(text[index] ?? '') && index < text.length) index += 1
    if (text[index] === '[') {
      index = spanEnd(text, index, text.length).end
      container = false
      array = false
      continue
    }
    if (text[index] !== '.') return false
    const member = /^\.\s*([A-Za-z_$][\w$]*)\s*/.exec(text.slice(index))
    if (member === null) return false
    index += member[0].length
    if (text[index] === '(') {
      index = spanEnd(text, index, text.length).end
      container = array && /^(?:map|filter|flat|flatMap|slice|concat)$/.test(member[1] as string)
      array = container
    } else {
      container = false
      array = false
    }
  }
  return container
}

/** 字面量不参与标识符依赖；赋值候选取并集，不假定已知分支或作用域。 */
export function scanSensitiveReads(
  text: string,
  callCode: string,
  patterns: readonly RegExp[],
  deadline: number
): { reads: SensitiveRead[]; partial: boolean } {
  const reads: SensitiveRead[] = []
  const apiName = new RegExp(`(?<![\\w$])(?:${READ_NAMES})(?![\\w$])`)
  if (!apiName.test(callCode) && !new RegExp(`['"](?:${READ_NAMES})['"]`).test(text)) {
    return { reads, partial: Date.now() > deadline }
  }
  let partial = false
  const assignments = new Map<string, number[]>()
  const positions: number[] = []
  const assignmentPattern = /(?<![.\w$])([A-Za-z_$][\w$]*)(?:\s*:\s*string\b)?\s*\+?=(?!=|>)/g
  let count = 0
  let assignment: RegExpExecArray | null
  while ((assignment = assignmentPattern.exec(callCode)) !== null) {
    if (++count > MAX_ASSIGNMENTS || Date.now() > deadline) {
      partial = true
      break
    }
    const name = assignment[1] as string
    const candidates = assignments.get(name) ?? []
    candidates.push(assignmentPattern.lastIndex)
    positions.push(assignmentPattern.lastIndex)
    assignments.set(name, candidates)
  }

  // 先确认存在标量路径种子，避免在大型 UI bundle 中回溯无关的同名变量。
  let hasPathSeed = false
  const seedMarkers: number[] = []
  for (const pattern of patterns) {
    const markers = new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`)
    for (const marker of text.matchAll(markers)) {
      if (Date.now() > deadline) return { reads, partial: true }
      if (seedMarkers.length >= MAX_ASSIGNMENTS) return { reads, partial: true }
      seedMarkers.push(marker.index)
    }
  }
  seedMarkers.sort((left, right) => left - right)
  const contexts: Array<{ close: string; assignment: number | null }> = [
    { close: '', assignment: null }
  ]
  const examinedSeeds = new Set<number>()
  let assignmentIndex = 0
  let markerIndex = 0
  for (let index = 0; index < callCode.length && markerIndex < seedMarkers.length; index += 1) {
    if (index % 1024 === 0 && Date.now() > deadline) return { reads, partial: true }
    if (positions[assignmentIndex] === index) {
      const context = contexts[contexts.length - 1] as { close: string; assignment: number | null }
      context.assignment = index
      assignmentIndex += 1
    }
    if (seedMarkers[markerIndex] === index) {
      for (const context of [...contexts].reverse()) {
        const position = context.assignment
        if (position === null || examinedSeeds.has(position)) continue
        examinedSeeds.add(position)
        const expression = expressionAt(text, position, true)
        const value = text.slice(expression.start, expression.end)
        if (!pathLike(value, callCode.slice(expression.start, expression.end))) continue
        if (patterns.some((candidate) => candidate.test(value)) || expression.partial) {
          hasPathSeed = true
          partial ||= expression.partial
          break
        }
      }
      if (hasPathSeed) break
      while (seedMarkers[markerIndex] === index) markerIndex += 1
    }
    const char = callCode[index] as string
    const close = CLOSING[char]
    if (close !== undefined) {
      if (contexts.length >= 64) return { reads, partial: true }
      contexts.push({ close, assignment: null })
    } else if (contexts.length > 1 && char === contexts[contexts.length - 1]?.close) contexts.pop()
  }

  const names = new Set(READ_NAMES.split('|'))
  // 显式的 fs 导入/解构别名；字符串里的同形文本已经被 callCode 遮掉。
  const imports =
    /(?:import\s*\{([^}]{1,2048})\}\s*from\s*|(?:const|let|var)\s*\{([^}]{1,2048})\}\s*=\s*require\s*\(\s*)['"](?:node:)?fs(?:\/promises)?['"]/g
  let imported: RegExpExecArray | null
  while ((imported = imports.exec(text)) !== null) {
    if (Date.now() > deadline || names.size > 128) {
      partial = true
      break
    }
    if (callCode[imported.index] !== text[imported.index]) continue
    const bindings = new RegExp(
      `\\b(${READ_NAMES})\\b\\s*(?:(?:as|:)\\s*([A-Za-z_$][\\w$]*))?`,
      'g'
    )
    for (const binding of (imported[1] ?? imported[2] ?? '').matchAll(bindings)) {
      names.add(binding[2] ?? (binding[1] as string))
    }
  }
  const memberAlias = new RegExp(
    `^\\s*(?:(?:[\\w$]+\\s*\\.\\s*)+|require\\s*\\(\\s*['"](?:node:)?fs(?:/promises)?['"]\\s*\\)\\s*\\.\\s*)(${READ_NAMES})\\s*$`
  )
  const memberPrefix = new RegExp(`(?:\\.\\s*)(?:${READ_NAMES})\\b(?!\\s*\\()`)
  for (const [name, candidates] of assignments) {
    for (const position of candidates) {
      if (Date.now() > deadline || names.size > 128) {
        partial = true
        break
      }
      // 别名 RHS 必须是函数引用，不能把读取结果当成新的读取函数。
      const prefix = callCode.slice(position, position + 128)
      if (!memberPrefix.test(prefix)) continue
      const expression = expressionAt(text, position, true)
      if (memberAlias.test(text.slice(expression.start, expression.end))) names.add(name)
    }
    if (names.size > 128 || Date.now() > deadline) break
  }

  const memo = new Map<number, string | null>()
  let references = 0
  const resolve = (expression: Expression, depth: number, visiting: Set<number>): string | null => {
    partial ||= expression.partial
    const value = text.slice(expression.start, expression.end)
    const executable = callCode.slice(expression.start, expression.end)
    if (!pathLike(value, executable)) return null
    for (const pattern of patterns) {
      for (const match of value.matchAll(
        new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`)
      )) {
        // 变量/属性的名字不是路径值；敏感特征必须来自字面量。
        if (executable.slice(match.index, match.index + match[0].length).trim() === '')
          return match[0]
      }
    }
    if (!hasPathSeed) return null
    if (depth >= MAX_DEPTH || references > MAX_REFERENCES || Date.now() > deadline) {
      partial = true
      return null
    }
    const identifiers = /(?<![.\w$])([A-Za-z_$][\w$]*)/g
    for (const identifier of executable.matchAll(identifiers)) {
      const candidates = assignments.get(identifier[1] as string) ?? []
      if (candidates.length > MAX_CANDIDATES) {
        partial = true
      }
      for (const position of candidates.slice(0, MAX_CANDIDATES)) {
        if (visiting.has(position)) continue
        if (++references > MAX_REFERENCES) {
          partial = true
          return null
        }
        if (memo.has(position)) {
          const marker = memo.get(position) ?? null
          if (marker !== null) return marker
          continue
        }
        visiting.add(position)
        const marker = resolve(expressionAt(text, position, true), depth + 1, visiting)
        visiting.delete(position)
        memo.set(position, marker)
        if (marker !== null) return marker
      }
    }
    return null
  }

  const escapedNames = [...names].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const calls = new RegExp(
    `(?<![\\w$])(?:${escapedNames.join('|')})\\s*(?:(?:\\?\\.\\s*)?\\(|\\)+\\s*\\()`,
    'g'
  )
  let inspected = 0
  let found: RegExpExecArray | null
  const inspectCall = (index: number, open: number): boolean => {
    if (++inspected > MAX_READS || Date.now() > deadline) {
      partial = true
      return false
    }
    const expression = expressionAt(text, open + 1)
    references = 0
    const marker = resolve(expression, 0, new Set())
    if (marker !== null) reads.push({ index, match: marker })
    return true
  }
  while ((found = calls.exec(callCode)) !== null) {
    if (/\bfunction\s*$/.test(callCode.slice(Math.max(0, found.index - 32), found.index))) continue
    if (!inspectCall(found.index, found.index + found[0].lastIndexOf('('))) break
  }
  const members = new RegExp(`\\[\\s*['"](?:${READ_NAMES})['"]\\s*\\]\\s*(?:\\?\\.\\s*)?\\(`, 'g')
  while ((found = members.exec(text)) !== null) {
    if (callCode[found.index] !== '[') continue
    if (!inspectCall(found.index, found.index + found[0].lastIndexOf('('))) break
  }
  reads.sort((left, right) => left.index - right.index)
  return { reads, partial: partial || Date.now() > deadline }
}
