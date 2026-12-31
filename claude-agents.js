import { createHash } from 'node:crypto'

export const childRef = (id) =>
  createHash('sha256').update(id).digest('hex').slice(0, 24)

const agentTask = (m) =>
  ['local_agent', 'remote_agent', 'agent'].includes(m.task_type) ||
  (!m.task_type && !!m.subagent_type)
const done = (status) => status === 'completed' || status === 'failed'
const failed = (status) =>
  ['failed', 'stopped', 'killed', 'cancelled'].includes(status)
const short = (value) =>
  typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, 140)
    : ''
const label = (data) =>
  (data.description !== data.prompt && short(data.description)) ||
  short(data.subagent_type)

// Claude identifies the call in tool_use_id and the worker in task_id.
// A resumed worker can have a new tool_use_id while its messages still
// reference the first one, so prefer agent_id (the worker's task_id).
export function claudeAgents(emit) {
  const calls = new Map()
  const tasks = new Map()
  const live = new Set()
  const messages = new Map()
  const aliases = new Map()
  let lastNotice
  let firstReply = true

  function update(id, patch) {
    const prior = calls.get(id)
    if (!id || (done(prior?.status) && !prior.previous)) return
    const item = {
      id,
      title: patch.title || prior?.title || '子 Agent',
      status: patch.status || prior?.status || 'in_progress',
      parent: patch.parent || prior?.parent,
      result: patch.result || (prior?.previous ? undefined : prior?.result),
      previous: !!patch.previous,
      childRef: patch.childRef || prior?.childRef,
    }
    if (prior && Object.keys(item).every((key) => prior[key] === item[key]))
      return
    calls.set(id, item)
    if (item.status === 'background') live.add(id)
    else live.delete(id)
    emit({ kind: 'tool', isAgent: true, name: 'Agent', ...item })
  }

  function parent(m) {
    return (
      tasks.get(m.agent_id)?.id ||
      aliases.get(m.parent_tool_use_id) ||
      m.parent_tool_use_id ||
      m.agent_id
    )
  }

  function task(m) {
    if (m.ambient || !m.task_id) return
    const known = tasks.get(m.task_id)
    const interrupted = m.reason === 'unfinished_at_resume'
    if (interrupted && known && !known.previous) return
    if (known?.run && m.run_id && m.run_id < known.run) return
    const resumed = known?.run && m.run_id && m.run_id !== known.run
    const id =
      ((!resumed || known?.previous) && known?.id) ||
      m.tool_use_id ||
      m.run_id ||
      m.task_id
    if (!known && !calls.has(id) && !agentTask(m)) return
    tasks.set(m.task_id, {
      id,
      run: m.run_id || known?.run,
      previous: interrupted,
    })
    if (m.tool_use_id) aliases.set(m.tool_use_id, id)
    if (
      m.subtype === 'task_notification' &&
      known &&
      !m.reason &&
      !calls.get(id)?.parent
    )
      lastNotice = m.run_id
    const info = m.patch || m
    const oldTitle =
      interrupted &&
      short(m.summary).match(
        /^Background agent "(.+)" didn't finish before the previous session ended/,
      )?.[1]
    const usage = m.usage
    const progress = [
      Number.isFinite(usage?.tool_uses) && usage.tool_uses + ' 次工具调用',
      short(m.last_tool_name),
      Number.isFinite(usage?.duration_ms) &&
        Math.round(usage.duration_ms / 1000) + ' 秒',
    ].filter(Boolean)
    update(id, {
      previous: interrupted,
      childRef: childRef(m.task_id),
      parent: tasks.get(m.parent_task_id)?.id || m.parent_tool_use_id,
      title:
        (interrupted &&
          '上轮未完成 · ' + (oldTitle || label(m) || '子 Agent')) ||
        (m.subtype === 'task_started' && label(m)) ||
        calls.get(id)?.title ||
        short(m.subagent_type),
      status:
        interrupted || failed(info.status)
          ? 'failed'
          : info.status === 'completed'
            ? 'completed'
            : info.is_backgrounded
              ? 'background'
              : undefined,
      result:
        (interrupted && '上次会话结束时未完成，未收到最终结果。') ||
        (!m.summary_is_report && short(m.summary)) ||
        progress.join(' · ') ||
        (m.subtype === 'task_progress' && label(m)),
    })
  }

  function launch(block, owner) {
    if (block.name === 'SendMessage') {
      // SendMessage may revive an old CLI worker. Its receipt acknowledges
      // delivery, not completion. Wait for the lifecycle before classifying.
      messages.set(block.id, { parent: owner })
      return true
    }
    if (block.name !== 'Agent' && block.name !== 'Task') return false
    const input = block.input || {}
    update(block.id, {
      title: label(input),
      parent: owner,
    })
    return true
  }

  function result(block, data) {
    const callId = block.tool_use_id
    const message = messages.get(callId)
    messages.delete(callId)
    const revived = data?.resumedAgentId || data?.revivedAgentId
    const known = revived && tasks.get(revived)
    const id = aliases.get(callId) || (known?.previous && known.id) || callId
    if (revived && !block.is_error && data.success !== false) {
      aliases.set(callId, id)
      tasks.set(revived, { id, run: known?.run })
      update(id, {
        childRef: childRef(revived),
        parent: message?.parent,
        title:
          calls.get(id)?.title?.replace(/^上轮未完成 · /, '') || '恢复子 Agent',
        status: 'background',
      })
      return true
    }
    if (message && !calls.has(id)) {
      emit({
        kind: 'tool',
        id,
        parent: message.parent,
        name: 'SendMessage',
        status:
          block.is_error || data?.success === false ? 'failed' : 'completed',
      })
      return true
    }
    if (!calls.has(id)) return false
    const taskId = data?.agentId || data?.taskId
    if (taskId && !tasks.has(taskId)) tasks.set(taskId, { id })
    const background =
      data?.isAsync ||
      data?.backgroundTaskId ||
      (calls.get(id).status === 'background' && data?.status !== 'completed') ||
      ['async_launched', 'remote_launched'].includes(data?.status)
    update(id, {
      childRef: taskId ? childRef(taskId) : undefined,
      status:
        block.is_error || data?.success === false || failed(data?.status)
          ? 'failed'
          : background
            ? 'background'
            : 'completed',
    })
    return true
  }

  // A worker can finish while the main model is still summarizing a
  // different worker. An earlier run's reply doesn't cover the new one.
  function anotherReport(origin) {
    if (origin?.kind !== 'task-notification') {
      // Very short jobs can all finish before the first main reply. Their
      // notifications are drained after it, even if queued_turn_count is 0.
      const early = firstReply && !!lastNotice
      firstReply = false
      return early
    }
    if (origin.runId && lastNotice && origin.runId !== lastNotice) return true
    lastNotice = undefined
    return false
  }

  return {
    parent,
    task,
    launch,
    result,
    anotherReport,
    running: () => live.size > 0,
  }
}
