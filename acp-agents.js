// ACP routes every child's output on the same pipe. Only a parent-owned
// announcement establishes a session link; never infer it from text or time.
const idOf = (value) =>
  typeof value === 'string' && value.trim() ? value : undefined
const label = (...values) =>
  values
    .find((v) => typeof v === 'string' && v.trim())
    ?.trim()
    .slice(0, 120)

function stateOf(state) {
  switch (state) {
    case 'running':
    case 'in_progress':
    case 'pending':
      return 'in_progress'
    case 'completed':
    case 'end_turn':
      return 'completed'
    case 'failed':
    case 'error':
    case 'cancelled':
    case 'canceled':
    case 'stopped':
      return 'failed'
    case 'background':
      return 'background'
  }
}

export function acpAgents(provider, emit) {
  const children = new Map()
  const aliases = new Map()
  const launches = new Map()

  function lifecycle(root, session, u) {
    const kind = u?.sessionUpdate
    const upsert = kind === 'subagent_update'
    const spawn = kind === 'subagent_spawned'
    if (
      !upsert &&
      !spawn &&
      ![
        'subagent_state_update',
        'subagent_progress',
        'subagent_finished',
      ].includes(kind)
    )
      return
    const owner = u.parent_session_id ?? u.parentSessionId
    if (owner != null && owner !== session) return
    const child = idOf(
      upsert
        ? u.sessionId
        : (u.child_session_id ?? u.childSessionId ?? u.subagentSessionId),
    )
    const task = idOf(u.subagent_id ?? u.subagentId)
    if ((!child && !task) || child === root || child === session) return
    const key = task && JSON.stringify([session, task])
    const byChild = child && children.get(child)
    const byTask = key && aliases.get(key)
    if (byChild && byTask && byChild !== byTask) return
    const prior = byChild || byTask
    if (
      prior &&
      (prior.owner !== session ||
        (child && prior.child && prior.child !== child))
    )
      return
    const agent = prior || {
      owner: session,
      id: 'acp-agent:' + JSON.stringify([session, child || task]),
      parent: children.get(session)?.id,
    }
    if (child) {
      agent.child = child
      children.set(child, agent)
    }
    if (key) aliases.set(key, agent)
    const state = u.state?.state ?? u.state ?? u.status
    const status =
      stateOf(state === 'idle' ? u.state?.stopReason : state) ||
      (spawn || kind === 'subagent_progress' ? 'in_progress' : undefined)
    agent.title = label(
      !prior || spawn ? u.description : undefined,
      u.name,
      agent.title,
      u.subagent_type,
      u.subagentType,
    )
    if (
      !status ||
      (kind === 'subagent_progress' &&
        ['completed', 'failed'].includes(agent.status))
    )
      return
    if (agent.status === status && agent.shown === agent.title) return
    agent.status = status
    agent.shown = agent.title
    emit({
      kind: 'tool',
      id: agent.id,
      parent: agent.parent,
      isAgent: true,
      name: 'Agent',
      title: agent.title || '子 Agent',
      status,
    })
  }

  // agy acknowledges the launch immediately. A completed invoke_subagent
  // call alone does not mean that the child finished its assignment.
  function launch(id, parent, u, meta) {
    const known = launches.get(id)
    const tool =
      u._meta?.['x.ai/tool']?.name ??
      meta?.['x.ai/tool']?.name ??
      u.rawInput?._toolName ??
      u.title ??
      u.kind
    const isAgy = provider === 'native-agy'
    if (
      !known &&
      !(isAgy ? /^invoke[_ ]subagent\b/i : /^spawn_subagent\b/i).test(tool)
    )
      return false
    const input = u.rawInput || {}
    const roles = Array.isArray(input.Subagents)
      ? input.Subagents.map((s) => label(s?.Role, s?.TypeName))
          .filter(Boolean)
          .join('、')
      : undefined
    const title = label(
      roles,
      input.Role,
      input.TypeName,
      input.subagent_type,
      input.description,
      known?.title,
    )
    const status = stateOf(u.status) || known?.status || 'in_progress'
    launches.set(id, { title, status })
    // Grok reports the actual child independently on session_notification.
    // Keep the launcher distinct and never print its delegated prompt.
    emit({
      kind: 'tool',
      id,
      parent,
      isAgent: isAgy,
      name: isAgy ? 'Agent' : 'spawn_subagent',
      title: title || (isAgy ? '子 Agent' : '启动子 Agent'),
      status: isAgy && status === 'completed' ? 'background' : status,
    })
    return true
  }
  return { lifecycle, launch, parent: (session) => children.get(session)?.id }
}
