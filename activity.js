import { randomUUID } from 'node:crypto'
// Native tools have already run. Never send a DSH tool-call for them.
export const clean = (value, limit = Infinity) => {
  if (typeof value !== 'string') return ''
  const text = value
    .replace(/\x1b\[[0-9;]*[a-z]/gi, '')
    .replace(
      /-{5}BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      '[已隐藏]',
    )
    .replace(
      /((?:authorization|cookie|password|passwd|secret|token|api[_-]?key)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\r\n]+)/gi,
      '$1[已隐藏]',
    )
    .replace(
      /\b(?:Bearer\s+|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w.+/=~-]+/gi,
      '[已隐藏]',
    )
    .replace(
      /(--(?:token|password|api-key|secret)\s+)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi,
      '$1[已隐藏]',
    )
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[已隐藏]@')
  return text.length > limit ? text.slice(0, limit) + '\n…（展示已截断）' : text
}
function fence(value, lang = '') {
  // Tool fields have already been redacted before entering the row. Never
  // trim their content by the length of an earlier tool (or of a whole turn).
  const text = lang ? value : clean(value, 8192)
  if (!text) return ''
  let width = 3
  for (const run of text.matchAll(/`{3,}/g))
    width = Math.max(width, run[0].length + 1)
  const mark = '`'.repeat(width)
  return '\n' + mark + lang + '\n' + text + '\n' + mark + '\n'
}
export function output(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value))
    return value
      .map((x) => output(x?.content ?? x?.text))
      .filter(Boolean)
      .join('\n')
  return value?.stdout || value?.stderr
    ? [value.stdout, value.stderr].filter(Boolean).join('\n')
    : value?.text || value?.output
}
export function diff(path, before, after) {
  if (typeof after !== 'string') return ''
  const lines = (s, prefix) =>
    typeof s === 'string' && s
      ? s
          .split('\n')
          .map((line) => prefix + line)
          .join('\n') + '\n'
      : ''
  return (path || '') + '\n' + lines(before, '-') + lines(after, '+')
}
function category(tool) {
  if (tool.previous) return '上轮子 Agent'
  if (tool.isAgent) return '子 Agent'
  const name = tool.name || ''
  if (tool.patch || /edit|write|fileChange|delete/i.test(name))
    return '文件变更'
  if (/search|grep|glob/i.test(name) || /\b(rg|grep|find)\s/.test(tool.command))
    return '搜索'
  if (
    /read|list/i.test(name) ||
    /\b(cat|head|tail|ls|sed|wc)\s/.test(tool.command)
  )
    return '读取'
  if (tool.command || /bash|execute|commandExecution/i.test(name)) return '命令'
  return tool.label || '工具'
}
const failed = (t) =>
  /failed|error|declined|cancelled|denied/i.test(t.status) || !!t.exit
const status = (t) =>
  failed(t)
    ? '失败'
    : t.status === 'background'
      ? '转入后台'
      : /completed|success/i.test(t.status)
        ? '完成'
        : '未确认'
function line(value, limit = 150) {
  if (typeof value !== 'string') return ''
  const s = clean(value)
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > limit ? s.slice(0, limit - 1) + '…' : s
}
function describe(t, hidden) {
  const label = category(t)
  if (hidden) return label
  if (t.isAgent) return line(t.title, 180) || '子 Agent'
  const command = line(t.command, 500).replace(
    /^(?:\S*\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+(['"])(.*)\1$/,
    '$2',
  )
  const action = command
    ? 'Bash'
    : { 读取: 'Read', 搜索: 'Search', 文件变更: 'Edit', 命令: 'Run' }[label] ||
      line(t.name, 40) ||
      'Tool'
  const target = line(
    command || t.title || t.path || t.patch?.split('\n')[0],
    180,
  )
  return target && target !== action ? action + '(' + target + ')' : action
}
function outcome(t, hidden) {
  const state = status(t)
  if (state === '未确认') return '执行中'
  if (hidden) return state
  const result = t.result?.trim()
  const parts = result?.split(/\r?\n/) || []
  const suffix = t.exit != null ? '退出码 ' + t.exit : state
  if (category(t) === '读取' && parts.length && !failed(t))
    return '返回 ' + parts.length + ' 行'
  if (!result) return suffix
  const detail =
    line(parts[0], 105) +
    (parts.length > 1 ? '  … 另 ' + (parts.length - 1) + ' 行' : '')
  return failed(t) ? suffix + ' · ' + detail : detail
}
// A live DSH paragraph is Markdown. Keep external text inert even when expanded.
const inline = (s) => '\x60' + s.replace(/\x60/g, 'ˋ') + '\x60'

// Use an inert text anchor for DSH's Markdown renderer. Tool output stays in
// the adjacent process block and is never part of the model-facing answer.
function renderEntry(t, live = false) {
  const heading =
    (t.parentSerial ? '子任务 #' + t.parentSerial + ' · ' : '') +
    category(t) +
    ' · ' +
    (live && status(t) === '未确认' ? '运行中' : status(t)) +
    (t.exit != null ? ' · 退出码 ' + t.exit : '')
  return (
    '\n\n**#' +
    t.serial +
    ' ' +
    heading +
    '** ' +
    inline(t.preview || category(t)) +
    (t.isAgent ? ' <!--dsh-child:' + (t.childRef || 'local') + '-->' : '') +
    '\n' +
    fence(t.command, 'sh') +
    fence(t.result, 'text') +
    fence(t.patch, 'diff')
  )
}
function renderTools(tools) {
  const counts = new Map()
  let errors = 0,
    details = ''
  for (const t of tools.values()) {
    const label = category(t)
    counts.set(label, (counts.get(label) || 0) + 1)
    if (failed(t)) errors++
    details += renderEntry(t)
  }
  return (
    '执行记录 · ' +
    Array.from(counts, ([label, n]) => label + ' ' + n).join(' · ') +
    (errors ? ' · 失败 ' + errors : '') +
    details
  )
}
function plan(steps) {
  const rows = steps
    .filter(Boolean)
    .map(
      (s) =>
        (s.status === 'completed'
          ? '✓ '
          : ['in_progress', 'inProgress'].includes(s.status)
            ? '▶ '
            : '○ ') + (s.step || s.content || ''),
    )
  return (
    '执行计划 · ' +
    steps.filter((s) => s?.status === 'completed').length +
    '/' +
    steps.length +
    '\n' +
    fence(rows.join('\n'))
  )
}
// DSH displays the first line in its native collapsed process row.
// The final block replaces streaming previews, including concurrent tool updates.
export async function* display(source, publish = () => {}, transcript = false) {
  let index = -1,
    kind = '',
    body = '',
    answer = false,
    receiptOnly = true,
    blockSize = 0
  const hideDetails = process.env.DSH_NATIVE_HIDE_DETAILS === '1'
  const tools = new Map()
  const pending = new Map()
  const serials = new Map()
  const agents = new Map()
  let anchor, agentAnchor
  const serialFor = (id) => {
    if (!serials.has(id)) serials.set(id, serials.size + 1)
    return serials.get(id)
  }
  let serial = 0
  const recent = new Map()
  const emitProgress = () =>
    publish({ count: serial, rows: [...recent.values()].slice(-30) })
  const end = () => ({
    type: 'block-end',
    index,
    block: {
      type: kind === 'text' ? 'text' : 'reasoning',
      text: kind === 'tool' ? renderTools(tools) : body,
    },
  })
  for await (const item of source) {
    if (!item || (hideDetails && item.kind === 'summary')) continue
    const next = typeof item === 'string' ? 'text' : item.kind
    if (next !== 'receipt') receiptOnly = false
    // Rotate long batches into adjacent process blocks. This bounds repeated
    // live rendering without dropping a later tool or its expandable details.
    if (
      next !== kind ||
      next === 'summary' ||
      (next === 'tool' && blockSize >= 65536)
    ) {
      if (kind) yield end()
      tools.clear()
      blockSize = 0
      body = ''
      kind = next
      if (transcript && kind === 'tool') {
        anchor = randomUUID()
        const text = '\n\n```dsh-native-run ' + anchor + '\n执行过程\n```\n\n'
        yield { type: 'block-start', index: ++index, blockType: 'text' }
        yield { type: 'text-delta', index, text }
        yield { type: 'block-end', index, block: { type: 'text', text } }
      }
      yield {
        type: 'block-start',
        index: ++index,
        blockType: kind === 'text' ? 'text' : 'reasoning',
      }
    }
    let delta = ''
    if (kind === 'text') {
      delta = item
      if (item.trim()) answer = true
    } else if (kind === 'tool') {
      const id = item.id ?? Symbol()
      const prior = tools.get(id)
      const t = prior ||
        pending.get(id) ||
        agents.get(id) || { serial: serialFor(id), started: Date.now() }
      if (item.isAgent) {
        t.isAgent = true
        if (t.previous && !item.previous) delete t.result
        t.previous = !!item.previous
        if (!hideDetails && /^[0-9a-f]{24}$/.test(item.childRef))
          t.childRef = item.childRef
      }
      if (item.parent != null && item.parent !== id)
        t.parentSerial = serialFor(item.parent)
      serial = serials.size
      const updated = { ...t }
      for (const k of ['title', 'path', 'name', 'command', 'patch'])
        if (typeof item[k] === 'string' && item[k]) updated[k] = item[k]
      if (!t.preview || item.command || item.title || item.path || item.patch)
        t.preview = describe(updated, hideDetails)
      let changed = false
      for (const key of [
        'name',
        'command',
        'path',
        'title',
        'result',
        'patch',
        'status',
        'exit',
      ]) {
        const v = item[key]
        if (v == null || v === '') continue
        if (key === 'exit' ? typeof v !== 'number' : typeof v !== 'string')
          continue
        const value = typeof v === 'string' && key !== 'status' ? clean(v) : v
        if (value !== t[key]) changed = true
        t[key] = value
      }
      if (hideDetails) {
        t.label = category(t)
        for (const field of [
          'name',
          'title',
          'path',
          'command',
          'result',
          'patch',
        ])
          delete t[field]
      }
      tools.set(id, t)
      if (t.isAgent) {
        agentAnchor ??= anchor
        agents.set(id, t)
        const counts = { total: 0, completed: 0, failed: 0 }
        for (const child of agents.values()) {
          if (child.previous) continue
          counts.total++
          if (failed(child)) counts.failed++
          else if (status(child) === '完成') counts.completed++
        }
        if (counts.total) publish({ agents: counts, agentAnchor })
      }
      const running = status(t) === '未确认'
      if (running) pending.set(id, t)
      else pending.delete(id)
      const row = {
        id: t.serial,
        title: t.preview,
        state: running
          ? 'running'
          : failed(t)
            ? 'failed'
            : t.status === 'background'
              ? 'background'
              : 'done',
        detail: outcome(t, hideDetails),
        started: t.started,
      }
      const last = recent.get(id)
      if (
        changed ||
        !last ||
        last.title !== row.title ||
        last.detail !== row.detail ||
        last.state !== row.state
      ) {
        recent.delete(id)
        recent.set(id, row)
        if (recent.size > 30) recent.delete(recent.keys().next().value)
        emitProgress()
        delta = renderEntry(t, true)
        blockSize += delta.length
      }
    } else if (kind === 'plan') {
      body = hideDetails ? plan(item.steps).split('\n')[0] : plan(item.steps)
      const current = item.steps.find((s) =>
        ['inProgress', 'in_progress'].includes(s?.status),
      )
      publish({
        plan:
          body.split('\n')[0] +
          (!hideDetails && current
            ? ' · ' + line(current.step || current.content)
            : ''),
      })
      delta = body + '\n\n'
    } else if (kind === 'receipt') {
      // DSH consumes the original inbox item in a local step. A text block
      // here would replace the real answer in the host's final output.
      body = item.text
      delta = body
    } else if (kind === 'summary') {
      body = '思考摘要\n' + fence(item.text)
      delta = body
    }
    if (kind === 'text') {
      if (!body) publish({ writing: true })
      body += delta
    }
    if (delta)
      yield {
        type: kind === 'text' ? 'text-delta' : 'reasoning-delta',
        index,
        text: delta,
      }
  }
  if (kind) yield end()
  if (!answer && !(receiptOnly && kind === 'receipt'))
    throw Error('CLI 未返回可展示的回答，请先核对执行状态，避免重复操作')
  yield { type: 'finish', reason: { kind: 'stop' } }
}
