// Read only usage for IDs already bound by the local native-agents plugin.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const cache = new Map()
const count = (n) => Number.isSafeInteger(n) && n >= 0
function dbRead(file, fn) {
  const { DatabaseSync } = require('node:sqlite')
  const uri = pathToFileURL(file)
  if (!fs.existsSync(file + '-wal')) uri.searchParams.set('immutable', '1')
  const db = new DatabaseSync(uri.href, {
    readOnly: true,
    allowExtension: false,
  })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

// Antigravity CLI stores CortexStepMetadata.model_usage in field 9.
// Read only varints and length-delimited submessages, never step_payload.
function fields(bytes, visit) {
  let i = 0
  function integer() {
    let v = 0
    for (let n = 0; n < 10 && i < bytes.length; n++) {
      const b = bytes[i++]
      v += (b & 127) * 2 ** (7 * n)
      if (b < 128) return v
    }
    throw Error('Invalid varint')
  }
  while (i < bytes.length) {
    const tag = integer(),
      id = Math.floor(tag / 8),
      wire = tag % 8
    if (!id) throw Error('Invalid field')
    if (wire === 0) visit(id, integer())
    else if (wire === 2) {
      const size = integer()
      if (size > bytes.length - i) throw Error('Invalid length')
      visit(id, bytes.subarray(i, i + size))
      i += size
    } else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else throw Error('Unexpected wire type')
    if (i > bytes.length) throw Error('Invalid field size')
  }
}
export function geminiUsage(rows, activity = {}) {
  let input = 0,
    output = 0,
    cached = 0,
    written = 0
  for (const { metadata } of rows) {
    fields(metadata, (id, msg) => {
      if (id === 1 && typeof msg !== 'number') {
        fields(msg, (field, seconds) => {
          if (
            field === 1 &&
            count(seconds) &&
            seconds > 0 &&
            seconds * 1000 <= Date.now()
          )
            activity.lastEventAt = Math.max(
              activity.lastEventAt || 0,
              seconds * 1000,
            )
        })
      }
      if (id !== 9 || typeof msg === 'number') return
      const u = {}
      fields(msg, (key, v) => {
        if ([2, 3, 4, 5].includes(key) && count(v)) u[key] = v
      })
      input += u[2] || 0
      output += u[3] || 0
      written += u[4] || 0
      cached += u[5] || 0
    })
  }
  return input + output + cached + written
    ? { input: input + cached + written, output, cached, written }
    : null
}

export function locate(provider, id, home) {
  if (provider === 'gemini')
    return path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'conversations',
      id + '.db',
    )
  if (provider === 'claude') {
    const root = path.join(
      process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
      'projects',
    )
    for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      const file = path.join(root, dir.name, id + '.jsonl')
      if (fs.existsSync(file)) return file
    }
  }
  if (provider === 'codex') {
    const root = process.env.CODEX_HOME || path.join(home, '.codex')
    const file = dbRead(
      path.join(root, 'state_5.sqlite'),
      (db) =>
        db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(id)
          ?.rollout_path,
    )
    if (
      file &&
      file.startsWith(root + path.sep) &&
      file.endsWith('-' + id + '.jsonl')
    )
      return file
  }
}
function readLines(entry, provider) {
  entry.tail.read(entry.file, (line) => {
    if (!line.includes(provider === 'codex' ? 'total_token_usage' : '"usage"'))
      return
    let event
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if (provider === 'codex') {
      if (event.type !== 'event_msg' || event.payload?.type !== 'token_count')
        return
      const info = event.payload.info,
        u = info?.total_token_usage
      if (!count(u?.input_tokens) || !count(u.output_tokens)) return
      entry.lastEventAt = Date.parse(event.timestamp) || entry.lastEventAt
      // Codex input already includes cache hits. Reasoning is part of output.
      entry.usage = {
        input: u.input_tokens,
        output: u.output_tokens,
        cached: u.cached_input_tokens || 0,
      }
      if (
        info.model_context_window > 0 &&
        count(info.last_token_usage?.total_tokens)
      )
        entry.context = {
          used: info.last_token_usage.total_tokens,
          window: info.model_context_window,
        }
    } else if (event.type === 'assistant') {
      const m = event.message,
        u = m?.usage
      if (!count(u?.input_tokens) || !count(u.output_tokens)) return
      entry.lastEventAt = Date.parse(event.timestamp) || entry.lastEventAt
      const written = u.cache_creation_input_tokens || 0,
        cached = u.cache_read_input_tokens || 0
      const next = {
        input: u.input_tokens + written + cached,
        output: u.output_tokens,
        cached,
        written,
      }
      const prev = entry.ids.get(m.id)
      entry.usage ??= { input: 0, output: 0, cached: 0, written: 0 }
      for (const key of Object.keys(next))
        entry.usage[key] += next[key] - (prev?.[key] || 0)
      if (m.id) entry.ids.set(m.id, next)
      entry.lastSize = next.input + next.output
    }
  })
}
export function nativeUsage(provider, id, home = os.homedir()) {
  if (
    !['gemini', 'codex', 'claude'].includes(provider) ||
    !/^[a-f0-9-]{36}$/i.test(id)
  )
    return
  const key = home + '/' + provider + '/' + id
  try {
    let entry = cache.get(key)
    const file = entry?.file || locate(provider, id, home)
    if (!file) return
    const st = fs.lstatSync(file)
    if (!st.isFile()) return
    if (!entry || st.ino !== entry.ino || st.size < entry.size) {
      entry = { file, ino: st.ino, ids: new Map(), tail: new JsonlTail(file) }
      if (cache.size >= 12) cache.delete(cache.keys().next().value)
      cache.set(key, entry)
    }
    if (provider === 'gemini') {
      const wal = fs.statSync(file + '-wal', { throwIfNoEntry: false })
      const stamp = [st.size, st.mtimeMs, wal?.size, wal?.mtimeMs].join('/')
      if (entry.stamp !== stamp) {
        entry.usage = dbRead(file, (db) =>
          geminiUsage(
            db
              .prepare(
                'SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx',
              )
              .iterate(),
            entry,
          ),
        )
        entry.stamp = stamp
      }
    } else {
      readLines(entry, provider)
      if (entry.tail.offset < st.size) return { loading: true }
    }
    entry.size = st.size
    return {
      usage: entry.usage,
      context: entry.context,
      lastSize: entry.lastSize,
    }
  } catch {
    cache.delete(key)
    return undefined
  }
}

// Bound each poll's transcript work. Retain only a partial line between reads.
class JsonlTail {
  offset = 0
  tail = Buffer.alloc(0)
  read(file, visit) {
    const n = Math.min(2097152, fs.statSync(file).size - this.offset)
    if (n <= 0) return
    const buf = Buffer.allocUnsafe(n)
    const fd = fs.openSync(file, 'r')
    let got
    try {
      got = fs.readSync(fd, buf, 0, n, this.offset)
    } finally {
      fs.closeSync(fd)
    }
    this.offset += got
    const data = Buffer.concat([this.tail, buf.subarray(0, got)])
    let start = 0,
      end
    while ((end = data.indexOf(10, start)) !== -1) {
      visit(data.toString('utf8', start, end))
      start = end + 1
    }
    this.tail =
      data.length - start > 4194304
        ? Buffer.alloc(0)
        : Buffer.from(data.subarray(start))
  }
}

const ongoing = new Map()
const nativeNames = {
  'native-agy': 'gemini',
  'native-codex': 'codex',
  'native-claude': 'claude',
}
const valid = (u) => count(u?.input) && count(u.output)
const validContext = (c) => count(c?.used) && count(c.window) && c.window > 0
function sum(a, b) {
  const result = {}
  for (const key of ['input', 'output', 'cached', 'written']) {
    if (count(a?.[key]) || count(b?.[key]))
      result[key] = (a?.[key] || 0) + (b?.[key] || 0)
  }
  return result
}
// Process previews are ephemeral and separate from persisted usage counters.
export function progress(id, provider, patch) {
  const live = ongoing.get(id)
  if (!live || live.provider !== provider) return null
  if (patch) {
    if (patch.rows) live.preview.writing = false
    Object.assign(live.preview, patch)
  }
  return live.preview
}
export function meter(env, previous = {}) {
  const stats = { ...previous }
  delete stats.steering
  delete stats.agents
  delete stats.agentAnchor
  const gemini = env.provider === 'native-agy'
  const baseline = gemini
    ? env.resume
      ? nativeUsage('gemini', env.resume)?.usage?.output
      : 0
    : undefined
  if (env.modelChanged) {
    delete stats.context
    delete stats.lastSize
    delete stats.window
  }
  const start = Date.now()
  // Keep identifiers in memory only. Count overlapping tool intervals once.
  const runningTools = new Set()
  let delta, firstOutput, toolsStarted
  let toolMs = 0
  ongoing.set(env.sessionId, {
    provider: env.provider,
    stats,
    preview: { rows: [], count: 0 },
  })
  env.record = (type, v) => {
    if (type === 'output') firstOutput ??= Date.now()
    if (type === 'toolTiming') {
      if (
        /completed|failed|cancel|error|success|background/i.test(v.status || '')
      ) {
        if (runningTools.delete(v.id) && !runningTools.size)
          toolMs += Math.max(0, Date.now() - toolsStarted)
      } else {
        if (!runningTools.size) toolsStarted = Date.now()
        runningTools.add(v.id)
      }
    }
    if (type === 'question')
      progress(env.sessionId, env.provider, { question: !!v })
    if (type === 'steering') stats.steering = v
    if (type === 'waiting')
      progress(env.sessionId, env.provider, { waiting: !!v })
    if (type === 'tool') stats.tools = (stats.tools || 0) + 1
    if (type === 'context' && validContext(v))
      stats.context = { used: v.used, window: v.window }
    if (type === 'lastSize' && count(v)) stats.lastSize = v
    if (type === 'window' && count(v)) stats.window = v
    if (type === 'usage' && valid(v)) {
      stats.usage = sum(null, v)
      if (previous.usage || !env.resume)
        delta = v.output - (previous.usage?.output || 0)
    }
    if (type === 'turnUsage' && valid(v)) {
      stats.usage = sum(previous.usage, v)
      delta = v.output
    }
  }
  return {
    stats,
    finish(ok, thread) {
      // A short child can finish between dock polls. Retain the last turn's
      // counts only, never the titles, commands or other process previews.
      const preview = progress(env.sessionId, env.provider)
      if (preview?.agents) {
        stats.agents = preview.agents
        if (preview.agentAnchor) stats.agentAnchor = preview.agentAnchor
      }
      ongoing.delete(env.sessionId)
      if (!stats.steering?.unknown && !stats.steering?.queued)
        delete stats.steering
      if (ok) {
        if (gemini && thread) {
          const snapshot = nativeUsage('gemini', thread)?.usage
          if (snapshot && count(baseline) && snapshot.output > baseline) {
            stats.usage = snapshot
            delta = snapshot.output - baseline
          }
        }
        stats.turns = (stats.turns || 0) + 1
        stats.tools ??= 0
        const end = Date.now()
        const ms = Math.max(0, end - start)
        stats.elapsedMs = (stats.elapsedMs || 0) + ms
        if (runningTools.size) toolMs += Math.max(0, end - toolsStarted)
        stats.toolMs = (stats.toolMs || 0) + toolMs
        if (firstOutput != null) {
          stats.firstMs =
            (stats.firstMs || 0) + Math.max(0, firstOutput - start)
          stats.firstCount = (stats.firstCount || 0) + 1
        }
        stats.speed =
          delta > 0 && ms > 0 ? Math.round((1000 * delta) / ms) : undefined
      }
    },
  }
}
export function readings(sessionId, provider, binding) {
  const live = ongoing.get(sessionId)
  const active = live?.provider === provider
  const stats = (active ? live.stats : binding?.stats) || {}
  const past =
    binding?.thread && nativeUsage(nativeNames[provider], binding.thread)
  const u =
    provider === 'native-codex' &&
    stats.usage &&
    (!past?.usage || stats.usage.output >= past.usage.output)
      ? stats.usage
      : past?.usage || stats.usage
  const c = stats.context ||
    past?.context || {
      used: stats.lastSize ?? past?.lastSize,
      window: stats.window,
    }
  const result = { active, loading: !!past?.loading }
  if (active && live.preview.question) result.question = true
  const agents = active ? live.preview.agents : stats.agents
  if (agents) result.agents = agents
  const anchor = active ? live.preview.agentAnchor : stats.agentAnchor
  if (anchor) result.agentAnchor = anchor
  if (stats.steering) result.steering = stats.steering
  for (const k of [
    'turns',
    'tools',
    'speed',
    'elapsedMs',
    'toolMs',
    'firstMs',
    'firstCount',
  ])
    if (count(stats[k])) result[k] = stats[k]
  if (valid(u)) Object.assign(result, sum(null, u))
  if (validContext(c)) Object.assign(result, { used: c.used, window: c.window })
  return result
}
