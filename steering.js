import { randomUUID } from 'node:crypto'
import { digest, scope } from './bridge.js'

// DSH owns admission and the visible steering bubble. Do not remove items from
// its inbox: remove() marks them canceled and claim() consumes unrelated input.
function keyOf(message) {
  return typeof message?.id === 'string' && message.id
    ? digest([message.id, message.content])
    : undefined
}
const user = (m) => m?.role === 'user' && m.source?.kind === 'user'
// QueueDock's "send now" removes the selected row and steers the same id.
// Direct steering has no matching next-turn insertion. Never infer a forced
// send from matching text: on Grok it can cancel the current generation.
function promotedFromQueue(session, message) {
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (
      event.type !== 'agent/inbox/spliced' ||
      event.data?.target !== 'next-turn'
    )
      continue
    if (event.data.inserted?.some((row) => row.id === message.id && user(row)))
      return true
  }
  return false
}
const scopeKey = ({ cwd, roots, readOnly, preset, approvalPolicy, access }) =>
  digest([cwd, roots, readOnly, preset, approvalPolicy, access])
function steerText(m) {
  const parts =
    typeof m.content === 'string'
      ? [{ type: 'text', text: m.content }]
      : m.content
  if (
    !Array.isArray(parts) ||
    !parts.every((b) => b?.type === 'text' && typeof b.text === 'string')
  )
    return
  const text = parts
    .map((b) => b.text)
    .join('\n')
    .trim()
  if (text && !/^(?:@(清空|交接|环境|总结)|\/clear)(?=\s|$)/.test(text))
    return text
}

// Only the new input suffix can belong to an inbox claim. Prior turns stay
// intact for handoff and compaction. Matching text alone is never sufficient.
export function admit(messages, receipts = {}) {
  const start = messages.findLastIndex((m) => m.role === 'assistant') + 1
  const seen = []
  // Once a later assistant block is durable, the corresponding user messages
  // cannot be new input. Retain receipts still in the inbox or current suffix.
  const done = new Set()
  const pruning = Object.keys(receipts).length > 0
  const remaining = messages.filter((message, i) => {
    if (!pruning || !user(message)) return true
    const key = keyOf(message)
    const receipt = key && receipts[key]
    if (!receipt) return true
    if (i < start) {
      done.add(key)
      return true
    }
    done.delete(key)
    seen.push(receipt)
    return false
  })
  for (const key of done) delete receipts[key]
  const only =
    seen.length > 0 &&
    !remaining
      .slice(start)
      .some((m) => m.role === 'user' && (!m.source || user(m)))
  return { remaining, seen, only }
}
export function receiptText(seen) {
  const count = (status) => seen.filter((s) => s.status === status).length
  const accepted = count('accepted')
  const queued = count('queued')
  const unknown = seen.length - accepted - queued
  return (
    '插话回执 · ' +
    [
      accepted && '原生 Agent 已接收 ' + accepted + ' 条',
      queued && '原生 Agent 已排队 ' + queued + ' 条',
      unknown && unknown + ' 条未确认送达，未自动重发，请核对执行结果',
    ]
      .filter(Boolean)
      .join('，')
  )
}

// The last reply can follow the main result in the same stdout batch. Give
// pending acknowledgements a short grace period without holding the turn open.
export async function waitForReceipts(pending, signal) {
  if (!pending.size || signal?.aborted) return
  let timer
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 350)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function listenForSteering(ctx, session, env, receipts, persist) {
  let handler,
    stopped = false,
    closed = false
  const sent = new Map()
  const pending = new Set()
  const states = new Map()
  const expected = scopeKey(env)
  function announce() {
    const values = [...states.values()]
    env.record?.(
      'steering',
      Object.fromEntries(
        [
          'sending',
          'replacing',
          'accepted',
          'queued',
          'rejected',
          'unknown',
          'deferred',
        ].map((k) => [k, values.filter((v) => v === k).length]),
      ),
    )
  }
  function update(id, result, initial = false) {
    const item = sent.get(id)
    if (!item || closed || item.final || (initial && item.updated)) return
    const status = ['queued', 'accepted', 'rejected', 'unknown'].includes(
      result?.status,
    )
      ? result.status
      : 'unknown'
    item.updated = true
    item.final = status === 'accepted' || status === 'rejected'
    if (status === 'rejected') delete receipts[item.key]
    else receipts[item.key] = { provider: env.provider, status }
    states.set(item.key, status)
    announce()
    // The write-ahead unknown receipt remains safe if an ACK cannot be saved.
    try {
      persist()
    } catch {}
  }
  env.updateSteer = (id, result) => update(id, result)
  function send(key, text, immediate) {
    const id = randomUUID()
    // Record intent before the external write. A crash between write and ACK
    // must not cause a destructive command to be executed twice on resume.
    receipts[key] = { provider: env.provider, status: 'unknown' }
    try {
      persist()
    } catch {
      delete receipts[key]
      states.set(key, 'deferred')
      announce()
      return false
    }
    sent.set(id, { key })
    states.set(
      key,
      immediate && env.provider === 'native-grok' ? 'replacing' : 'sending',
    )
    announce()
    let result
    try {
      result = handler({ id, text, immediate })
    } catch {
      result = { status: 'unknown' }
    }
    const job = Promise.resolve(result)
      .then(
        (r) => update(id, r, true),
        () => update(id, { status: 'unknown' }, true),
      )
      .finally(() => pending.delete(job))
    pending.add(job)
    return true
  }
  function pump() {
    if (stopped || env.signal.aborted || !handler) return
    const agent = ctx.agents.get(session.id)
    const queue = agent?.inbox?.nextStep
    if (!queue?.length) return
    if (agent.session && agent.session.id !== session.id) return
    const selected = agent.model?.current?.()
    if (
      selected &&
      (selected.provider !== env.provider ||
        (selected.model && selected.model !== env.model))
    )
      return
    if (scopeKey(scope(ctx, session)) !== expected) return
    for (const m of queue) {
      if (stopped || !handler || env.signal.aborted) break
      if (!user(m)) continue
      const key = keyOf(m)
      if (!key) break
      if (receipts[key]) continue
      if (states.has(key)) break
      const text = steerText(m)
      if (!text) {
        states.set(key, 'deferred')
        announce()
        break
      }
      if (!send(key, text, promotedFromQueue(session, m))) break
    }
  }
  function schedule() {
    // Host projections are committed after the splice notification in some builds.
    queueMicrotask(() => {
      try {
        pump()
      } catch {
        /* Unsent messages remain with DSH. */
      }
    })
  }
  const off = ctx.on?.('session/event', (s, event) => {
    if (
      s.id === session.id &&
      event.type === 'agent/inbox/spliced' &&
      event.data?.target === 'next-step'
    )
      schedule()
  })
  env.onSteer = (fn) => {
    if (stopped) return () => {}
    handler = fn
    schedule()
    return () => {
      if (handler === fn) handler = undefined
    }
  }
  return async () => {
    stopped = true
    handler = undefined
    off?.()
    await waitForReceipts(pending, env.signal)
    for (const [id, item] of sent)
      if (!item.updated) update(id, { status: 'unknown' })
    closed = true
  }
}
