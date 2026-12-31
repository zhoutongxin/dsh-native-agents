// One registry per native run. Only accept an explicit edge from a known
// parent. A shared app-server can also send events from unrelated threads.
const label = (s) => (typeof s === 'string' ? s.trim().slice(0, 64) : '')
const statusOf = (state) => {
  if (state === 'completed') return 'completed'
  if (
    ['interrupted', 'failed', 'errored', 'notFound', 'systemError'].includes(
      state,
    )
  )
    return 'failed'
  if (['running', 'pendingInit', 'active', 'started'].includes(state))
    return 'in_progress'
}

export function codexAgents(root, emit) {
  const children = new Map()
  function track(id, owner, state, name, restart = false) {
    if (!id || typeof id !== 'string' || id === root || id === owner) return
    const previous = children.get(id)
    const row = previous ?? {
      id: 'codex-agent:' + id,
      parent: children.get(owner)?.id,
      title: 'Codex 子任务 ' + (children.size + 1),
    }
    const status = statusOf(state) ?? row.status ?? 'in_progress'
    const title = name || row.title
    // A completed spawn/wait call is not a completed child. Late snapshots
    // from those calls must not reopen a finished task.
    if (
      previous &&
      !restart &&
      row.status !== 'in_progress' &&
      status === 'in_progress'
    )
      return
    if (row.status === status && row.title === title) return
    Object.assign(row, { status, title })
    children.set(id, row)
    emit({
      kind: 'tool',
      isAgent: true,
      name: 'Agent',
      id: row.id,
      parent: row.parent,
      title,
      status,
    })
  }

  function collaboration(item, owner, done) {
    if (item.senderThreadId && item.senderThreadId !== owner) return
    const states = item.agentsStates ?? {}
    const targets = new Set([
      ...(item.receiverThreadIds ?? []),
      ...Object.keys(states),
    ])
    const spawn = item.tool === 'spawnAgent'
    const restart = ['resumeAgent', 'followupTask', 'sendInput'].includes(
      item.tool,
    )
    if (spawn && done && !targets.size && statusOf(item.status) === 'failed') {
      emit({
        kind: 'tool',
        isAgent: true,
        name: 'Agent',
        id: 'codex-spawn:' + item.id,
        parent: children.get(owner)?.id,
        title: '启动 Codex 子任务',
        status: 'failed',
      })
    }
    for (const id of targets) {
      // A message from a worker to a sibling does not establish parentage.
      if (owner !== root && !spawn && !children.has(id)) continue
      let state = states[id]?.status
      if (state === 'shutdown') {
        if (['completed', 'failed'].includes(children.get(id)?.status)) continue
        state = 'interrupted'
      }
      if (!state && done) {
        if (spawn && statusOf(item.status) === 'failed') state = 'failed'
        else if (item.tool === 'interruptAgent' && item.status === 'completed')
          state = 'interrupted'
        else if (restart && item.status === 'completed') state = 'running'
      }
      if (state || spawn || item.tool === 'wait')
        track(id, owner, state, undefined, restart && done)
    }
  }

  // Return a parent id only for item notifications from a registered child.
  // Never turn its assistant output, reasoning or completion into root events.
  return (method, p) => {
    if (method === 'thread/started' && p.thread) {
      const t = p.thread
      const source = t.source?.subAgent?.thread_spawn
      const owner = t.parentThreadId ?? source?.parent_thread_id
      if (owner !== root && !children.has(owner)) return
      const role = label(t.agentRole ?? source?.agent_role)
      const name =
        label(t.agentNickname ?? source?.agent_nickname) ||
        label(source?.agent_path)
      track(
        t.id,
        owner,
        t.status?.type,
        [name, role].filter(Boolean).join(' · '),
      )
      return
    }
    const owner = p.threadId
    const child = children.get(owner)
    if (owner !== root && !child) return
    if (child) {
      const turn = p.turnId ?? p.turn?.id
      if (method === 'turn/started') {
        child.turn = turn
        track(owner, root, 'running', undefined, true)
        return
      }
      if (turn && child.turn && turn !== child.turn) return
      if (method === 'turn/completed' || method === 'thread/status/changed') {
        track(owner, root, p.turn?.status ?? p.status?.type)
        return
      }
    }
    const item = p.item
    const done = method === 'item/completed'
    if (!item || (!done && method !== 'item/started')) return
    if (item.type === 'subAgentActivity') {
      track(
        item.agentThreadId,
        owner,
        item.kind,
        label(item.agentPath),
        item.kind === 'started',
      )
    } else if (item.type === 'collabAgentToolCall') {
      collaboration(item, owner, done)
    } else if (
      child &&
      item.type !== 'reasoning' &&
      item.type !== 'agentMessage'
    ) {
      return child.id
    }
  }
}
