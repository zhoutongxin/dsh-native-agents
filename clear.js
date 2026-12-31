import { randomUUID } from 'node:crypto'

const marker = 'native-agents-context-clear'
const success = (text) => ({ kind: 'success', text })
const failure = (text) => ({ kind: 'error', text })
const busy = '当前会话还有任务或待发消息，请等处理结束后再输入 /clear。'

// Replacements affect DSH's model-facing view only. Its append-only log
// continues to drive the human transcript, workspace and permissions.
export async function clearHistory(session, signal) {
  const events = await session.readEvents()
  signal.throwIfAborted()
  const changes = []
  let span = []
  function commitSpan() {
    if (!span.length) return
    const sources = span
    span = []
    if (sources.every((seq) => events[seq].data.source?.kind === marker)) return
    changes.push([
      'user/message',
      {
        role: 'user',
        id: randomUUID(),
        source: { kind: marker },
        content: [{ type: 'text', text: '此前对话上下文已清除。' }],
      },
      {
        surfaceOp: {
          op: 'replace',
          startSeq: sources[0],
          endSeq: sources.at(-1),
        },
        sourceEventSeqs: sources,
      },
    ])
  }
  for (const seq of session.surface.nodes) {
    const type = events[seq]?.type
    if (type === 'system/message' || type === 'developer/message') commitSpan()
    else if (
      ['user/message', 'assistant/message', 'tool/result'].includes(type)
    )
      span.push(seq)
    else throw Error('会话上下文已变化')
  }
  commitSpan()
  if (!changes.length) return false
  session.append(changes)
  return true
}

export function clearCommand(ctx, native, reset) {
  return {
    name: 'clear',
    description: '清除当前 Agent 的对话上下文，保留聊天记录和工作区',
    recordInput: false,
    async handler({ agent, rawInput, attachments, signal }) {
      if (rawInput.trim() || attachments?.length)
        return failure('请单独输入 /clear，清除后再发送新任务。')
      if (signal.aborted) return failure('已取消清除。')
      const route = agent.model.current()
      if (!route?.provider) return failure('请先选择 Agent 和模型。')
      let job
      try {
        job = agent.runMaintenance(async (maintenance) => {
          const cancel = AbortSignal.any([signal, maintenance])
          cancel.throwIfAborted()
          if (agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length)
            return failure(busy)
          const session = agent.session
          if (Object.hasOwn(native, route.provider)) {
            reset(session.id, route.provider)
            return success(
              '已清除 ' +
                native[route.provider].name +
                ' 的对话上下文。下条消息将开启新的原生会话，历史记录、工作区和其他 Agent 不变。',
            )
          }
          if (!(await clearHistory(session, cancel)))
            return success('DSH 当前没有需要清除的对话上下文。')
          try {
            await ctx.sessions.flush(session)
          } catch {
            return failure(
              '当前窗口已清除上下文，但保存失败。重启前请检查会话状态。',
            )
          }
          return success(
            '已清除 DSH 的对话上下文。历史记录、工作区和各 CLI 会话不变。',
          )
        })
      } catch {
        return failure(busy)
      }
      try {
        return await job
      } catch {
        return failure('未能清除当前 Agent 的上下文，请检查会话状态。')
      }
    },
  }
}
