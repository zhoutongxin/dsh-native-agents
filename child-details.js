import { constants } from 'node:fs'
import { open, readdir, lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { childRef } from './claude-agents.js'
import { clean, output } from './activity.js'
import { locate } from './usage.js'

// 0.7.0 did not save worker ids. Resolve the original title from this
// session's own Claude step, never from a client-supplied path or prompt.
function previousWorker(session, anchor, serial) {
  if (!/^[a-f0-9-]{36}$/.test(anchor) || !/^\d+$/.test(serial)) return
  const event = session.snapshotEvents().findLast((e) => {
    const message = e.data?.message
    return (
      e.type === 'assistant/message' &&
      message?.source?.provider === 'native-claude' &&
      message.content?.some(
        (b) =>
          b.type === 'text' &&
          b.text
            .trimStart()
            .startsWith('\x60\x60\x60dsh-native-run ' + anchor + '\n'),
      )
    )
  })
  if (!event) return
  const prefix = '**#' + serial + ' 子 Agent · '
  for (const b of event.data.message.content) {
    if (b.type !== 'reasoning') continue
    const line = b.text.split('\n').find((s) => s.startsWith(prefix))
    const title = line
      ?.match(/\*\* `([^`]+)`$/)?.[1]
      ?.replace(/^上轮未完成 · /, '')
    if (title && title !== '子 Agent') return { title, time: event.time }
  }
}

const agentFile = /^agent-(a[0-9a-f]{6,48})\.jsonl$/
const openFile = async (file) => {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  if (!(await handle.stat()).isFile()) {
    await handle.close()
    throw Error('无效记录')
  }
  return handle
}
async function matchWorker(dir, ref, legacy) {
  const found = []
  for (const file of await readdir(dir, { withFileTypes: true })) {
    const id = agentFile.exec(file.name)?.[1]
    if (!file.isFile() || !id) continue
    if (ref) {
      if (childRef(id) === ref) return id
      continue
    }
    if (!legacy) continue
    const meta = await openFile(join(dir, 'agent-' + id + '.meta.json')).catch(
      () => null,
    )
    if (!meta) continue
    try {
      if ((await meta.stat()).size > 262144) continue
      const data = JSON.parse(await meta.readFile('utf8'))
      if (
        clean(data.description)
          .replace(/\s+/g, ' ')
          .trim()
          .replaceAll('`', 'ˋ') === legacy.title
      )
        found.push(id)
    } catch {
    } finally {
      await meta.close()
    }
  }
  if (found.length === 1) return found[0]
}

// Read on explicit click only. No private reasoning, prompt, API payload,
// raw session id or arbitrary file ever goes into the browser response.
export async function childDetails(
  thread,
  session,
  { ref, anchor, serial, tools },
) {
  if (
    process.env.DSH_NATIVE_HIDE_DETAILS === '1' ||
    !/^[0-9a-f-]{36}$/.test(thread)
  )
    return
  const legacy = !ref && previousWorker(session, anchor, serial)
  if (!legacy && !/^[0-9a-f]{24}$/.test(ref)) return
  const file = locate('claude', thread, homedir())
  if (!file) return
  const root = file.slice(0, -6),
    dir = join(root, 'subagents')
  if (!(await lstat(root)).isDirectory() || !(await lstat(dir)).isDirectory())
    return
  const id = await matchWorker(dir, ref, legacy)
  if (!id) return
  const handle = await openFile(join(dir, 'agent-' + id + '.jsonl'))
  const rows = new Map(),
    replies = []
  let last,
    final = false
  try {
    for await (const line of handle.readLines()) {
      if (!line.includes('"message"')) continue
      let e
      try {
        e = JSON.parse(line)
      } catch {
        continue
      }
      if (
        e.sessionId !== thread ||
        e.agentId !== id ||
        !['assistant', 'user'].includes(e.type)
      )
        continue
      const time = Date.parse(e.timestamp)
      if (!Number.isFinite(time) || (legacy && time > legacy.time + 1000))
        continue
      last = time
      const msg = e.message
      if (!msg) continue
      const parts = Array.isArray(msg.content) ? msg.content : []
      if (e.type === 'user' && !parts.some((b) => b.type === 'tool_result'))
        final = false
      for (const b of parts) {
        if (
          e.type === 'assistant' &&
          b.type === 'text' &&
          typeof b.text === 'string' &&
          b.text.trim()
        ) {
          final = msg.stop_reason === 'end_turn'
          replies.push({ text: clean(b.text), time, final })
        }
        if (e.type === 'assistant' && b.type === 'tool_use') {
          final = false
          if (
            !tools ||
            !b.id ||
            ['Agent', 'Task', 'SendMessage'].includes(b.name)
          )
            continue
          const input = b.input || {}
          const target = clean(
            input.command ||
              input.file_path ||
              input.pattern ||
              input.path ||
              input.query,
          )
          rows.set(b.id, {
            id: rows.size + 1,
            title:
              clean(b.name) +
              (target
                ? '(' + target.replace(/\s+/g, ' ').slice(0, 180) + ')'
                : ''),
            state: '未确认',
            text: [],
            sh: input.command ? target.split('\n') : [],
            diff: [],
          })
        }
        if (
          e.type === 'user' &&
          b.type === 'tool_result' &&
          rows.has(b.tool_use_id)
        ) {
          const row = rows.get(b.tool_use_id)
          row.state = b.is_error ? '失败' : '完成'
          row.text = clean(output(b.content)).split(/\r?\n/)
        }
      }
    }
  } finally {
    await handle.close()
  }
  if (last) return { last, final, replies, tools: [...rows.values()] }
}

export function registerChildDetails(ctx, threadFor) {
  ctx.inject?.(['webServer'], (host) =>
    host.effect(() =>
      host.webServer.register({
        kind: 'exact',
        path: '/native-agents/child',
        async handler(req, res, peer) {
          const send = (code, data = {}) => {
            res.writeHead(code, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            })
            res.end(JSON.stringify(data))
          }
          if (
            req.method !== 'POST' ||
            peer?.principal?.kind !== 'owner' ||
            req.headers['x-native-agents'] !== 'child'
          )
            return send(403)
          const q = new URL(req.url, 'http://dsh.internal').searchParams
          const id = q.get('sessionId'),
            session = id && host.sessions.get(id)
          if (!session) return send(404)
          try {
            const thread = threadFor(id)
            const result = await childDetails(thread, session, {
              ref: q.get('ref'),
              anchor: q.get('anchor'),
              serial: q.get('serial'),
              tools: q.get('tools') === '1',
            })
            if (result && thread === threadFor(id)) return send(200, result)
          } catch {}
          return send(404)
        },
      }),
    ),
  )
}
