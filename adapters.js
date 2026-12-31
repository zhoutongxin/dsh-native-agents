import { diff, output } from './activity.js'
import { connect, executable } from './transport.js'
import { waitForReceipts } from './steering.js'
import { acpAgents } from './acp-agents.js'
import { codexAgents } from './codex-agents.js'
import { claudeAgents } from './claude-agents.js'
import { questionBroker, unanswered } from './questions.js'

export const agents = {
  'native-codex': { name: 'Codex CLI', bin: 'codex', protocol: codex },
  'native-claude': { name: 'Claude Code', bin: 'claude', protocol: claude },
  'native-grok': { name: 'Grok / Cursor', bin: 'grok', protocol: acp },
  'native-agy': { name: 'Gemini · Antigravity', bin: 'agy', protocol: acp },
}
const activity = (io, event) => io.emit(event, true)
const plan = (io, steps) => {
  if (Array.isArray(steps) && steps.length)
    activity(io, { kind: 'plan', steps })
}
export function run(env) {
  const { bin, protocol } = agents[env.provider]
  const path = executable(bin)
  if (!path) throw new Error('未找到 ' + bin + '，请安装并登录对应 CLI')
  return connect(path, cliArgs(env), env, protocol)
}
export function cliArgs(env) {
  const { bin } = agents[env.provider]
  const full = env.access === 'danger-full-access' && !env.readOnly
  const model = env.model === 'default' ? env.defaultModel : env.model
  let args
  if (bin === 'codex')
    args = ['app-server', '-c', 'features.default_mode_request_user_input=true']
  else if (bin === 'grok')
    args = [
      ...env.roots.flatMap((dir) => ['--add-dir', dir]),
      '--permission-mode',
      full ? 'bypassPermissions' : 'default',
      '--sandbox',
      full ? 'disabled' : 'enabled',
      'agent',
      '--no-leader',
      ...(full ? ['--always-approve'] : []),
      ...(model ? ['--model', model] : []),
      'stdio',
    ]
  else if (bin === 'agy')
    args = [
      'acp',
      full ? '--dangerously-skip-permissions' : '--sandbox',
      ...env.roots.flatMap((dir) => ['--add-dir', dir]),
    ]
  else
    args = [
      '-p',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--replay-user-messages',
      '--permission-mode',
      full ? 'bypassPermissions' : env.readOnly ? 'plan' : 'manual',
      '--permission-prompt-tool',
      'stdio',
      ...(!full && !env.readOnly
        ? [
            '--settings',
            JSON.stringify({
              sandbox: {
                enabled: true,
                autoAllowBashIfSandboxed: false,
                allowUnsandboxedCommands: false,
                failIfUnavailable: true,
              },
            }),
          ]
        : []),
      ...(env.readOnly
        ? [
            '--restricted',
            '--strict-mcp-config',
            '--tools',
            'Read,Glob,Grep,AskUserQuestion',
          ]
        : []),
      ...(model ? ['--model', model] : []),
      ...(env.effort ? ['--effort', env.effort] : []),
      ...(env.resume ? ['--resume', env.resume] : []),
      ...env.roots.flatMap((dir) => ['--add-dir', dir]),
    ]
  if (['grok', 'agy'].includes(bin) && env.readOnly)
    throw new Error('此 CLI 暂无法强制执行 DSH 只读策略，本轮未启动')
  return args
}

async function openCodexThread(io, e, opts) {
  if (!e.resume) return io.rpc('thread/start', opts)
  const threadId = e.resume
  const resume = () => io.rpc('thread/resume', { ...opts, threadId })
  let result
  try {
    result = await resume()
  } catch (error) {
    const archived = /(?:^|\s)session ([a-f0-9-]+) is archived\b/i.exec(
      error.message,
    )
    if (archived?.[1] !== threadId) throw error
    e.signal?.throwIfAborted()
    const restored = await io.rpc('thread/unarchive', { threadId })
    if (restored?.thread?.id !== threadId)
      throw Error('Codex 未确认恢复原线程，已停止')
    e.signal?.throwIfAborted()
    result = await resume()
  }
  if (result?.thread?.id !== threadId)
    throw Error('Codex 返回的会话 ID 与绑定不符，已停止')
  return result
}

export function codex(io, e) {
  const questions = questionBroker(e)
  const pending = new Set()
  let thread,
    children,
    turnId,
    offSteer,
    starting,
    ended = false,
    delta = false
  return {
    async start() {
      await io.rpc('initialize', {
        clientInfo: { name: 'dsh_native_agents', version: '0.9.0' },
      })
      io.send({ method: 'initialized' })
      const full = e.access === 'danger-full-access' && !e.readOnly
      const approvalPolicy =
        full || e.readOnly || e.approvalPolicy === 'never'
          ? 'never'
          : 'on-request'
      const opts = {
        cwd: e.cwd,
        model: e.model === 'default' ? e.defaultModel : e.model,
        approvalPolicy,
        sandbox: e.readOnly
          ? 'read-only'
          : full
            ? 'danger-full-access'
            : 'workspace-write',
      }
      const result = await openCodexThread(io, e, opts)
      e.signal?.throwIfAborted()
      if (result.sandbox?.type === 'dangerFullAccess' && !full)
        throw Error('Codex 仍返回完全权限，已取消本轮')
      thread = result.thread.id
      children = codexAgents(thread, (row) => activity(io, row))
      e.defaults ??= {}
      if (!Object.hasOwn(e.defaults, 'effort'))
        e.defaults.effort = result.reasoningEffort ?? e.modelDefault ?? null
      if (e.effort) e.defaults.overridden = true
      e.save(thread)
      e.report?.('model', result.model)
      e.report?.('thinking')
      const sandboxPolicy = full
        ? { type: 'dangerFullAccess' }
        : e.readOnly
          ? { type: 'readOnly', networkAccess: false }
          : {
              type: 'workspaceWrite',
              writableRoots: e.roots,
              networkAccess: false,
              excludeTmpdirEnvVar: true,
              excludeSlashTmp: true,
            }
      const effort =
        e.effort || (e.defaults.overridden ? e.defaults.effort : undefined)
      starting = Promise.withResolvers()
      try {
        const started = await io.rpc('turn/start', {
          ...(effort ? { effort } : {}),
          ...(e.speed
            ? {
                serviceTierForTurn: e.speed === 'fast' ? 'priority' : 'default',
              }
            : {}),
          threadId: thread,
          cwd: e.cwd,
          sandboxPolicy,
          approvalPolicy,
          input: [
            { type: 'text', text: e.prompt, text_elements: [] },
            ...e.images.map((url) => ({ type: 'image', url })),
          ],
        })
        turnId = started?.turn?.id
      } finally {
        starting.resolve()
        starting = undefined
      }
      if (!ended && turnId)
        offSteer = e.onSteer?.(async ({ id, text }) => {
          if (ended || e.signal?.aborted) return { status: 'rejected' }
          let request
          try {
            request = io.rpc('turn/steer', {
              threadId: thread,
              expectedTurnId: turnId,
              clientUserMessageId: id,
              input: [{ type: 'text', text, text_elements: [] }],
            })
            pending.add(request)
            const reply = await request
            return { status: reply?.turnId === turnId ? 'accepted' : 'unknown' }
          } catch (err) {
            const rejected =
              err.notSent ||
              err.codexErrorInfo?.activeTurnNotSteerable != null ||
              [-32601, -32602].includes(err.rpcCode) ||
              (Number.isInteger(err.rpcCode) &&
                /no active turn|turn (?:id )?mismatch|turn is not steerable|not an active turn/i.test(
                  err.message,
                ))
            return { status: rejected ? 'rejected' : 'unknown' }
          } finally {
            pending.delete(request)
          }
        })
    },
    async message({ method, params: p = {}, id }) {
      // Notifications can arrive in the same stdout batch as turn/start.
      const target = p.turnId ?? p.turn?.id
      if (target && starting) await starting.promise
      const stale = turnId && target && target !== turnId
      if (id != null) {
        const reply = (result) => io.send({ jsonrpc: '2.0', id, result })
        if (
          method === 'item/tool/requestUserInput' ||
          method === 'mcpServer/elicitation/request'
        ) {
          const kind = method === 'item/tool/requestUserInput' ? 'codex' : 'mcp'
          if (
            !thread ||
            thread !== p.threadId ||
            !turnId ||
            stale ||
            ended ||
            (kind === 'codex' && !target) ||
            (kind === 'mcp' && !p.serverName)
          )
            return reply(unanswered(kind))
          return questions.request(id, kind, p, reply)
        }
        if (
          [
            'item/commandExecution/requestApproval',
            'item/fileChange/requestApproval',
          ].includes(method)
        ) {
          const ok =
            p.threadId === thread &&
            !stale &&
            !ended &&
            !e.readOnly &&
            (await e.ask(method, p.itemId, p))
          return reply({ decision: ok ? 'accept' : 'decline' })
        }
        if (method === 'item/permissions/requestApproval')
          return reply({ permissions: {}, scope: 'turn' })
        return io.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Unsupported request' },
        })
      }
      if (!thread || ended || (p.threadId === thread && stale)) return
      if (method === 'serverRequest/resolved' && p.threadId === thread)
        return questions.cancel(p.requestId)
      const parent = children(method, p)
      if (p.threadId !== thread && !parent) return
      if (method === 'thread/tokenUsage/updated' && p.tokenUsage) {
        const { total, last, modelContextWindow } = p.tokenUsage
        e.report?.('usage', {
          input: total.inputTokens,
          output: total.outputTokens,
          cached: total.cachedInputTokens,
        })
        e.report?.('context', {
          used: last?.totalTokens,
          window: modelContextWindow,
        })
      }
      if (method === 'turn/plan/updated') plan(io, p.plan)
      if (method === 'item/agentMessage/delta') {
        delta = true
        io.emit(p.delta)
      }
      const t = p.item
      const done = method === 'item/completed'
      if (done && t.type === 'agentMessage') {
        if (!delta) io.emit(t.text)
        delta = false
      }
      if (done && t.type === 'reasoning' && t.summary?.length)
        activity(io, { kind: 'summary', text: t.summary.join('\n') })
      if (
        (done || method === 'item/started') &&
        [
          'commandExecution',
          'fileChange',
          'mcpToolCall',
          'webSearch',
          'dynamicToolCall',
        ].includes(t.type)
      ) {
        if (!done) e.report?.('tool', t.type)
        activity(io, {
          kind: 'tool',
          id: parent ? parent + ':tool:' + t.id : t.id,
          ...(parent ? { parent } : {}),
          name: t.type,
          title: t.tool || t.query || t.changes?.[0]?.path,
          command: t.command,
          result:
            t.aggregatedOutput ||
            t.error?.message ||
            output(t.result?.content || t.contentItems),
          patch: t.changes?.map((c) => c.path + '\n' + c.diff).join('\n'),
          status: t.status || (done ? 'completed' : 'in_progress'),
          exit: t.exitCode,
        })
      }
      if (method === 'turn/completed') {
        ended = true
        questions.close()
        offSteer?.()
        if (pending.size) await waitForReceipts(pending, e.signal)
        io.finish(
          p.turn.status === 'completed'
            ? null
            : new Error(p.turn.error?.message || p.turn.status),
        )
      }
    },
  }
}

export function claude(io, e) {
  const questions = questionBroker(e)
  const questionTools = new Set()
  const workers = claudeAgents((event) => activity(io, event))
  const owners = new Map()
  let awaitingWorkers = false
  const todos = new Set()
  const pending = new Map()
  const responses = new Map()
  const totals = { input: 0, output: 0, cached: 0, written: 0 }
  let closed = false,
    unregister,
    idle
  let partial = false
  let wrote = false
  let separate = false

  function reply(text) {
    if (!text) return
    io.emit(separate ? '\n\n' + text : text)
    separate = false
    wrote = true
  }

  function settle(uuid, result) {
    const id = pending.get(uuid)
    if (!pending.delete(uuid)) return
    responses.set(id, result)
    e.updateSteer?.(id, result)
  }
  function close(reason) {
    if (closed) return
    closed = true
    questions.close()
    clearTimeout(idle)
    e.signal?.removeEventListener('abort', abort)
    for (const uuid of pending.keys())
      settle(uuid, { status: 'unknown', reason })
    unregister?.()
  }
  const abort = () => close('Claude 已中断，未确认是否处理补充消息')

  // A hook can drop a message, or an older CLI can omit a follow-up.
  // Bound only the gap before a new turn, never an active worker or tool.
  function waitForTurn(error, ms = 90000) {
    clearTimeout(idle)
    idle = setTimeout(() => {
      close('Claude 未返回补充消息的处理回执，请核对结果')
      io.finish(error)
    }, ms)
    idle.unref?.()
  }

  // An input replay or lifecycle 'queued' only confirms the local write.
  // A UUID on a model request acknowledges delivery before the final result.
  function messageIds(m) {
    return Array.isArray(m.user_message_uuids)
      ? m.user_message_uuids
      : [m.user_message_uuid]
  }

  async function steer({ id, text }) {
    if (responses.has(id)) return responses.get(id)
    if (closed || e.signal?.aborted)
      return { status: 'rejected', reason: 'Claude 已结束' }
    if (!text?.trim()) return { status: 'rejected', reason: '补充消息为空' }
    // Claude lists at most 64 UUIDs including the initial prompt.
    if (pending.size >= 63)
      return { status: 'rejected', reason: 'Claude 待确认消息过多' }
    const uuid = globalThis.crypto.randomUUID()
    let result
    try {
      if (
        io.send({
          type: 'user',
          uuid,
          // Claude can move eligible tools to the background for a human
          // priority message. Without the origin it always interrupts.
          priority: 'now',
          origin: { kind: 'human' },
          parent_tool_use_id: null,
          message: { role: 'user', content: [{ type: 'text', text }] },
        }) === false
      )
        return { status: 'rejected', reason: 'Claude 输入通道已关闭' }
      pending.set(uuid, id)
      result = { status: 'queued', reason: '已优先发送到 Claude，等待请求回执' }
    } catch {
      result = { status: 'unknown', reason: '无法确认 Claude 是否收到补充消息' }
    }
    responses.set(id, result)
    return result
  }

  return {
    start() {
      io.send({
        type: 'user',
        uuid: globalThis.crypto.randomUUID(),
        message: {
          role: 'user',
          content: [
            { type: 'text', text: e.prompt },
            ...e.images.map((url) => {
              const [mime, data] = url.slice(5).split(';base64,')
              return {
                type: 'image',
                source: { type: 'base64', media_type: mime, data },
              }
            }),
          ],
        },
      })
      if (e.signal?.aborted) return abort()
      e.signal?.addEventListener('abort', abort, { once: true })
      unregister = e.onSteer?.(steer)
    },
    async message(m) {
      if (closed) return
      if (m.type === 'control_cancel_request')
        return questions.cancel(m.request_id)
      if (
        m.type === 'system' &&
        [
          'task_started',
          'task_progress',
          'task_updated',
          'task_notification',
        ].includes(m.subtype)
      ) {
        workers.task(m)
        if (workers.running()) {
          clearTimeout(idle)
          idle = undefined
        } else if (awaitingWorkers) {
          awaitingWorkers = false
          waitForTurn(
            new Error('Claude 子任务已结束，未收到主回复，请核对执行结果'),
          )
        }
        return
      }
      const owner = workers.parent(m)
      if (owner && !['assistant', 'user', 'control_request'].includes(m.type))
        return
      const requesting =
        m.type === 'system' &&
        m.subtype === 'status' &&
        m.status === 'requesting'
      if (
        pending.size &&
        !owner &&
        !m.isReplay &&
        (requesting ||
          m.type === 'assistant' ||
          (m.type === 'stream_event' && m.event?.type === 'message_start'))
      ) {
        for (const uuid of messageIds(m)) settle(uuid, { status: 'accepted' })
      }
      if (
        !owner &&
        idle &&
        (m.type === 'assistant' ||
          m.type === 'control_request' ||
          (m.type === 'stream_event' && m.event?.type !== 'ping') ||
          requesting ||
          (m.type === 'system' && m.subtype === 'init'))
      ) {
        clearTimeout(idle)
        idle = undefined
      }
      if (m.type === 'system' && m.subtype === 'init') {
        e.save(m.session_id)
        e.report?.('model', m.model)
        e.report?.('thinking')
      }
      if (m.type === 'control_request') {
        const q = m.request
        const respond = (response) =>
          io.send({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: m.request_id,
              response,
            },
          })
        if (q.subtype === 'can_use_tool' && q.tool_name === 'AskUserQuestion') {
          if (q.tool_use_id) questionTools.add(q.tool_use_id)
          return questions.request(m.request_id, 'claude', q.input, respond)
        }
        const ok =
          q.subtype === 'can_use_tool' &&
          (await e.ask(q.tool_name, q.tool_use_id || m.request_id, q.input))
        const response = ok
          ? { behavior: 'allow', updatedInput: q.input }
          : { behavior: 'deny', message: '未获授权' }
        respond(response)
      }
      if (m.type === 'stream_event' && m.event.delta?.type === 'text_delta') {
        partial = true
        reply(m.event.delta.text)
      }
      if (m.type === 'assistant') {
        const u = m.message.usage
        if (u && !owner)
          e.report?.(
            'lastSize',
            u.input_tokens +
              (u.cache_read_input_tokens || 0) +
              (u.cache_creation_input_tokens || 0) +
              (u.output_tokens || 0),
          )
        for (const b of m.message.content) {
          if (b.type === 'tool_use') {
            e.report?.('tool', b.name)
            if (workers.launch(b, owner)) continue
            if (owner) owners.set(b.id, owner)
            if (b.name === 'AskUserQuestion') questionTools.add(b.id)
            const v = b.input || {}
            if (!owner && b.name === 'TodoWrite' && Array.isArray(v.todos)) {
              todos.add(b.id)
              plan(io, v.todos)
            } else
              activity(io, {
                kind: 'tool',
                id: b.id,
                ...(owner ? { parent: owner } : {}),
                name: b.name === 'AskUserQuestion' ? '向你提问' : b.name,
                title: v.pattern || v.query || v.url || v.description,
                path: v.file_path || v.path,
                command: v.command,
                patch:
                  b.name === 'Edit'
                    ? diff(v.file_path, v.old_string, v.new_string)
                    : b.name === 'Write'
                      ? diff(v.file_path, '', v.content)
                      : undefined,
              })
          }
          if (!owner && b.type === 'text' && !partial) reply(b.text)
        }
        if (!owner) partial = false
      }
      if (m.type === 'user' && Array.isArray(m.message?.content)) {
        for (const b of m.message.content) {
          if (b.type !== 'tool_result') continue
          const data = m.tool_use_result || m.toolUseResult
          if (workers.result(b, data)) continue
          const parent = owners.get(b.tool_use_id) || owner
          owners.delete(b.tool_use_id)
          const question = questionTools.delete(b.tool_use_id)
          if (!todos.delete(b.tool_use_id) || b.is_error)
            activity(io, {
              kind: 'tool',
              id: b.tool_use_id,
              ...(parent ? { parent } : {}),
              status: b.is_error
                ? 'failed'
                : data?.detachedToolCall || data?.backgroundTaskId
                  ? 'background'
                  : 'completed',
              result:
                question && !b.is_error ? '已提交回答' : output(b.content),
            })
        }
      }
      if (m.type === 'result') {
        const u = m.usage
        const models = Object.values(m.modelUsage || {})
        if (models.length === 1) e.report?.('window', models[0].contextWindow)
        if (u) {
          const cached = u.cache_read_input_tokens || 0,
            written = u.cache_creation_input_tokens || 0
          // Streaming-input result.usage is per Claude turn; one DSH call
          // can cover multiple Claude turns when follow-ups arrive late.
          totals.input += u.input_tokens + cached + written
          totals.output += u.output_tokens
          totals.cached += cached
          totals.written += written
          e.report?.('turnUsage', { ...totals })
        }
        if (m.session_id) e.save(m.session_id)
        const error =
          m.is_error || m.subtype?.startsWith('error')
            ? new Error(m.result || m.errors?.join(' ') || m.subtype)
            : null
        // A priority message can end the previous generation before starting
        // the new one on this very same stdin stream. Don't kill its process.
        const ids = messageIds(m)
        const preempted =
          !e.signal?.aborted &&
          ['aborted_streaming', 'aborted_tools'].includes(m.terminal_reason) &&
          (m.queued_turn_count == null || m.queued_turn_count > 0) &&
          [...pending.keys()].some((uuid) => !ids.includes(uuid))
        if (error && !preempted) {
          close('Claude 本轮出错，补充消息处理状态未确认')
          return io.finish(error)
        }
        for (const uuid of ids)
          settle(
            uuid,
            error || m.num_turns === 0
              ? {
                  status: 'unknown',
                  reason: 'Claude 未执行模型请求，补充消息可能被钩子拦截',
                }
              : { status: 'accepted' },
          )
        // At --resume an unfinished_at_resume notice can produce a zero-turn
        // success *before* the user input is consumed (even with an empty
        // queue). Also sent when multiple completions share one response.
        const more = workers.anotherReport(m.origin)
        const merged =
          m.origin?.kind === 'task-notification' && m.num_turns === 0
        // An async Agent returns a launch receipt. Ending stdin on the
        // first result here would kill its workers and discard their answers.
        awaitingWorkers = workers.running()
        if (!pending.size && !awaitingWorkers && !merged && !more) {
          close()
          return io.finish(null)
        }
        separate = wrote
        partial = false
        if (!awaitingWorkers) {
          // A nonempty earlier reply may also include a notice picked up
          // mid-turn. Allow the next turn to start, but don't hang if it
          // was already handled. Never shorten a pending user's grace.
          if (more && !merged && !pending.size) return waitForTurn(null, 1500)
          waitForTurn(
            preempted
              ? new Error('Claude 让出本轮后未确认补充消息，请核对执行结果')
              : merged
                ? new Error('Claude 子任务汇总尚未返回，请核对执行结果')
                : null,
          )
        }
      }
    },
  }
}

export function acp(io, e) {
  const questions = questionBroker(e)
  const questionTools = new Set()
  const agents = acpAgents(e.provider, (event) => activity(io, event))
  let sessionId,
    permissionFailure,
    awaitingResult = false,
    loading = true
  const grok = e.provider === 'native-grok'
  const replacements = new Set()
  const interjections = new Set()
  let wroteText = false,
    separate = false

  // A second agy prompt steers the original run. Grok instead has separate
  // operations for a normal interjection and the queue's explicit Send now.
  async function promptWithSteering(init, prompt) {
    const primary = io.rpc('session/prompt', { sessionId, prompt })
    if (!e.onSteer || (!grok && e.provider !== 'native-agy')) return primary
    const version = /^v?(\d+)\.(\d+)/.exec(init.agentInfo?.version || '')
    let unsupported =
      !grok &&
      version &&
      (+version[1] === 0 || (+version[1] === 1 && +version[2] < 5))
    let open = true,
      noInterject = false
    const pending = new Set()
    const continuations = []
    const unknown = {
      status: 'unknown',
      reason: 'CLI 未确认插入结果，请勿自动重发',
    }
    const unsupportedResult = {
      status: 'rejected',
      reason: '当前 CLI 不支持运行中插入',
    }
    let end
    const closed = new Promise((resolve) => {
      end = resolve
    })
    async function send({ id, text, immediate }) {
      try {
        if (!grok || immediate) {
          if (grok) replacements.add(id)
          const request = io.rpc('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text }],
            ...(grok ? { _meta: { promptId: id, sendNow: true } } : {}),
          })
          // Track responses even if they arrive before the old prompt ends.
          const next = { id, settled: false }
          next.response = Promise.resolve(request).then(
            (result) => {
              next.settled = true
              return { result }
            },
            (error) => {
              next.settled = true
              return { error }
            },
          )
          continuations.push(next)
          const { result, error } = await next.response
          if (error) throw error
          if (grok && result?._meta?.promptId && result._meta.promptId !== id)
            return unknown
          return result?.stopReason === 'end_turn'
            ? { status: 'accepted' }
            : unknown
        }
        interjections.add(id)
        const reply = await io.rpc('_x.ai/interject', {
          sessionId,
          text,
          interjectionId: id,
        })
        const result = reply?.result ?? reply
        // Older hosts can return an empty extension result. Don't equate
        // protocol success with a positive delivery receipt.
        const verdict =
          typeof result === 'string'
            ? result
            : (result?.status ?? result?.outcome ?? result?.delivery)
        if (
          result?.queued_for_next_turn === true ||
          result?.queuedForNextTurn === true ||
          verdict === 'queued_for_next_turn' ||
          verdict === 'queued'
        )
          return { status: 'queued', reason: '已进入 Grok 插话队列，等待送达' }
        if (result?.delivered === true || verdict === 'delivered')
          return { status: 'accepted' }
        if (verdict === 'rejected' || verdict === 'unsupported')
          return { status: 'rejected', reason: 'Grok 拒绝插入' }
        return unknown
      } catch (err) {
        if (err?.notSent)
          return { status: 'rejected', reason: 'CLI 已关闭，插入消息未发送' }
        if (err?.rpcCode === -32601) {
          if (!grok) unsupported = true
          else if (!immediate) noInterject = true
          return unsupportedResult
        }
        if (err?.rpcCode === -32602)
          return { status: 'rejected', reason: 'CLI 不接受插入参数' }
        return unknown
      }
    }
    const off = e.onSteer(async ({ id, text, immediate }) => {
      if (!open || e.signal?.aborted)
        return { status: 'rejected', reason: '当前回合已结束' }
      if (unsupported || (grok && !immediate && noInterject))
        return unsupportedResult
      if (typeof text !== 'string' || !text.trim())
        return { status: 'rejected', reason: '仅支持插入非空文本' }
      const ack = Promise.race([send({ id, text, immediate }), closed])
      pending.add(ack)
      try {
        return await ack
      } finally {
        pending.delete(ack)
      }
    })
    try {
      let current = await primary
      // A replacement owns the rest of the output. Do not turn the old
      // send_now cancellation into an error or close the live stdio process.
      for (let i = 0; i < continuations.length; i++) {
        if (e.signal?.aborted) break
        const next = continuations[i]
        if (grok) {
          if (
            current.stopReason === 'cancelled' &&
            current._meta?.cancelTrigger === 'send_now'
          ) {
            separate = wroteText
          } else if (current.stopReason !== 'end_turn') break
        } else {
          // agy may answer the original RPC early. A still-running latest
          // prompt on a supported version can outlive the receipt grace period.
          if (!version || next.settled || i !== continuations.length - 1)
            continue
        }
        const { result, error } = await next.response
        if (error) {
          if (current.stopReason === 'cancelled') throw error
          continue
        }
        if (!result?.stopReason) continue
        if (grok && result._meta?.promptId && result._meta.promptId !== next.id)
          throw Error('Grok 返回了其他请求的回执，请核对当前会话')
        current = result
      }
      return current
    } finally {
      open = false
      off?.()
      if (pending.size) await waitForReceipts(pending, e.signal)
      end(unknown)
    }
  }
  return {
    async start() {
      const init = await io.rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          elicitation: { form: {} },
          ...(grok ? { _meta: { askUserQuestion: true } } : {}),
        },
      })
      if (e.images.length && !init.agentCapabilities?.promptCapabilities?.image)
        throw new Error('当前 ACP 不支持图片')
      const options = { cwd: e.cwd, mcpServers: [] }
      let selected, config
      if (e.resume) {
        if (!init.agentCapabilities?.loadSession)
          throw new Error('此 ACP 无法恢复，请用 @清空 开始新会话')
        sessionId = e.resume
        const loaded = await io.rpc('session/load', { ...options, sessionId })
        if (loaded?.sessionId && loaded.sessionId !== sessionId)
          throw Error('ACP 返回了不同的会话 ID，已保留原绑定')
        config = loaded?.configOptions
        selected = loaded?.models?.currentModelId
      } else {
        const created = await io.rpc('session/new', options)
        sessionId = created.sessionId
        config = created.configOptions
        selected = created.models?.currentModelId
        if (e.provider === 'native-agy') e.initialModel = selected
        // Preserve the new ID even if model configuration fails before the prompt.
        e.save(sessionId)
      }
      e.report?.('thinking')
      if (e.model === 'default') e.report?.('model', selected)
      if (e.provider === 'native-grok') {
        e.defaults ??= {}
        async function set(configId, value) {
          const option = config?.find((o) => o.id === configId)
          if (option?.currentValue === value) return
          if (option?.options && !option.options.some((o) => o.value === value))
            throw Error('当前模型不支持 ' + configId + '=' + value)
          const updated = await io.rpc('session/set_config_option', {
            sessionId,
            configId,
            value,
          })
          config = updated?.configOptions
          if (config?.find((o) => o.id === configId)?.currentValue !== value)
            throw Error(
              'Grok 未应用 ' + configId + '=' + value + '，请重新读取模型',
            )
        }
        const model = e.model === 'default' ? e.defaultModel : e.model
        if (model && selected !== model) await set('model', model)
        for (const [id, value] of [
          ['reasoning_effort', e.effort],
          [
            'fast',
            e.speed ? (e.speed === 'fast' ? 'true' : 'false') : undefined,
          ],
        ]) {
          const option = config?.find((o) => o.id === id)
          if (!option && value !== undefined)
            throw Error('此 Grok 模型不支持 ' + id)
          if (!option) continue
          e.defaults[id] ??= option.currentValue
          await set(id, value ?? e.defaults[id])
        }
      } else if (e.defaultModel || (e.model && e.model !== 'default')) {
        const modelId = e.defaultModel || e.wireModel || e.model
        await io.rpc('session/set_model', { sessionId, modelId })
        e.report?.('model', modelId)
      }
      e.save(sessionId)
      loading = false
      const res = await promptWithSteering(init, [
        { type: 'text', text: e.prompt },
        ...e.images.map((url) => {
          const [mimeType, data] = url.slice(5).split(';base64,')
          return { type: 'image', mimeType, data }
        }),
      ]).finally(() => questions.close())
      if (res.usage) {
        const u = res.usage
        e.report?.('turnUsage', {
          input: u.inputTokens,
          output: u.outputTokens,
          cached: u.cachedReadTokens,
          written: u.cachedWriteTokens,
        })
      }
      // Some ACP servers also return end_turn after a cancelled permission request.
      if (permissionFailure)
        return io.finish(
          new Error(permissionFailure + '。该操作未获授权，原会话已保留。'),
        )
      if (res.stopReason !== 'end_turn')
        return io.finish(new Error(res.stopReason))
      if (awaitingResult)
        return io.finish(
          new Error(
            'CLI 仅返回工具活动，未确认最终结果。请先核对执行状态，避免重复操作。',
          ),
        )
      io.finish(null)
    },
    async message({ method, params: p, id }) {
      if (method === '$/cancelRequest' || method === 'notifications/cancelled')
        return questions.cancel(p?.requestId ?? p?.id)
      if (id != null) {
        if (
          method === 'elicitation/create' ||
          (grok && method === '_x.ai/ask_user_question')
        ) {
          const kind = method === 'elicitation/create' ? 'acp' : 'grok'
          const reply = (result) => io.send({ jsonrpc: '2.0', id, result })
          if (kind === 'acp' && p?.mode !== 'form')
            return io.send({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32602,
                message: 'Only form elicitation is supported',
              },
            })
          if (
            loading ||
            !p?.sessionId ||
            p._meta?.isReplay ||
            (p.sessionId !== sessionId && !agents.parent(p.sessionId))
          )
            return reply(unanswered(kind))
          if (p.toolCallId)
            questionTools.add(JSON.stringify([p.sessionId, p.toolCallId]))
          return questions.request(id, kind, p, reply)
        }
        if (method !== 'session/request_permission')
          return io.send({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: 'Unsupported request' },
          })
        const opt = p.options.find((x) => x.kind === 'allow_once')
        const ok =
          !loading &&
          sessionId === p.sessionId &&
          opt &&
          (await e.ask(p.toolCall.title, p.toolCall.toolCallId, p.toolCall))
        if (!ok && !loading && sessionId === p.sessionId)
          permissionFailure ??= opt
            ? e.approvalFailure || '操作未获批准'
            : 'CLI 未提供单次授权选项'
        io.send({
          jsonrpc: '2.0',
          id,
          result: {
            outcome: ok
              ? { outcome: 'selected', optionId: opt.optionId }
              : { outcome: 'cancelled' },
          },
        })
      }
      if (
        loading ||
        !p?.sessionId ||
        p._meta?.isReplay ||
        p.update?._meta?.isReplay
      )
        return
      const parent = agents.parent(p.sessionId)
      if (p.sessionId !== sessionId && !parent) return
      if (
        method === 'session/update' ||
        (grok && method === '_x.ai/session_notification')
      )
        agents.lifecycle(sessionId, p.sessionId, p.update)
      if (
        parent &&
        (method !== 'session/update' ||
          !['tool_call', 'tool_call_update'].includes(p.update?.sessionUpdate))
      )
        return
      if (
        grok &&
        method === '_x.ai/queue/changed' &&
        replacements.delete(p.runningPromptId)
      ) {
        e.updateSteer?.(p.runningPromptId, { status: 'accepted' })
      }
      if (
        grok &&
        method === '_x.ai/session/steer_settled' &&
        interjections.delete(p.interjectionId)
      ) {
        const status =
          p.state === 'delivered'
            ? 'accepted'
            : p.state === 'queued_for_next_turn'
              ? 'queued'
              : 'unknown'
        e.updateSteer?.(p.interjectionId, { status })
      }
      if (method !== 'session/update' || !p.update) return
      const u = p.update
      if (
        u.sessionUpdate === 'agent_message_chunk' &&
        u.content.type === 'text'
      ) {
        if (u.content.text.trim()) awaitingResult = false
        if (u.content.text) {
          io.emit(separate ? '\n\n' + u.content.text : u.content.text)
          separate = false
          wroteText = true
        }
      }
      if (u.sessionUpdate === 'usage_update')
        e.report?.('context', { used: u.used, window: u.size })
      if (u.sessionUpdate === 'tool_call') {
        if (!parent) awaitingResult = true
        e.report?.('tool', u.kind || 'tool')
      }
      if (u.sessionUpdate === 'plan') plan(io, u.entries)
      if (['tool_call', 'tool_call_update'].includes(u.sessionUpdate)) {
        if (!u.toolCallId) return
        const toolId = parent
          ? 'acp-tool:' + JSON.stringify([p.sessionId, u.toolCallId])
          : u.toolCallId
        if (agents.launch(toolId, parent, u, p._meta)) return
        const parts = Array.isArray(u.content) ? u.content : []
        const v = u.rawInput || {}
        const question =
          questionTools.has(JSON.stringify([p.sessionId, u.toolCallId])) ||
          v.variant === 'AskUserQuestion' ||
          u.title === 'ask_user_question'
        activity(io, {
          kind: 'tool',
          id: toolId,
          ...(parent ? { parent } : {}),
          name: question ? '向你提问' : u.kind,
          status: u.status,
          title:
            v.pattern ||
            v.query ||
            v.path ||
            v.file_path ||
            u.locations?.[0]?.path ||
            u.title,
          exit: u.rawOutput?.exitCode,
          command: Array.isArray(v.command) ? v.command.join(' ') : v.command,
          path: v.file_path || v.path || u.locations?.[0]?.path,
          result: question
            ? u.status === 'completed'
              ? '已结束提问'
              : undefined
            : output(parts.filter((x) => x.type === 'content')) ||
              output(u.rawOutput),
          patch: parts
            .filter((x) => x.type === 'diff')
            .map((x) => diff(x.path, x.oldText, x.newText))
            .join('\n'),
        })
      }
    },
  }
}
