// Human answers are scoped to a single CLI run and RPC. They never pass
// through DSH's tool permission policy, even in bypass/never modes.
function check(ok) {
  if (!ok) throw new Error('无法安全提交该问题')
}
const text = (v) => typeof v === 'string' && !!v.trim()
function distinct(values) {
  check(values.every(text) && new Set(values).size === values.length)
}

// DSH removes a trailing recommendation badge when submitting a choice.
// Some CLIs (notably Grok) resolve the original label back to an option id.
function originalLabel(options, value) {
  if (options?.some((o) => o.label === value)) return value
  const matches = options?.filter(
    (o) =>
      o.label.replace(
        /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i,
        '',
      ) === value,
  )
  check(matches?.length === 1)
  return matches[0].label
}

function formField(key, field, request) {
  const multi = field.type === 'array'
  const schema = multi ? field.items : field
  check(
    !field.writeOnly &&
      !field.isSecret &&
      !schema.isSecret &&
      !schema.writeOnly,
  )
  check(!/^(password|secret|token)$/i.test(schema.format || ''))
  check(
    !/password|passphrase|secret|access[_-]?token|api[_-]?key|密码|密钥/i.test(
      key,
    ),
  )
  const choices = schema.oneOf ?? schema.anyOf
  let pairs
  if (choices) {
    pairs = choices.map((o) => [o.title || o.const, o.const])
  } else if (schema.enum) {
    pairs = schema.enum.map((value, i) => [
      schema.enumNames?.[i] || value,
      value,
    ])
  } else if (field.type === 'boolean') {
    pairs = [
      ['是', true],
      ['否', false],
    ]
  } else {
    check(['string', 'integer', 'number'].includes(field.type))
  }
  if (pairs) {
    check(pairs.length)
    if (field.type !== 'boolean') distinct(pairs.map(([, value]) => value))
  }
  const values = new Map(pairs)
  const required = request.requestedSchema.required?.includes(key)
  return {
    key,
    required,
    question: field.title || key,
    header: request.serverName ? 'MCP · ' + request.serverName : '表单',
    detail: [request.message, field.description, required ? '必填' : '可跳过']
      .filter(Boolean)
      .join('\n'),
    multiSelect: multi,
    options: pairs?.map(([label, value]) => ({
      label,
      description:
        typeof value === 'string' && value !== label ? value : undefined,
    })),
    convert(input) {
      if (pairs) {
        check(input.every((label) => values.has(label)))
        if (multi) {
          check(
            input.length >= (field.minItems ?? 0) &&
              input.length <= (field.maxItems ?? Infinity),
          )
          return input.map((label) => values.get(label))
        }
        return values.get(input[0])
      }
      const value = input[0]
      if (field.type === 'string') {
        const n = Array.from(value).length
        check(n >= (field.minLength ?? 0) && n <= (field.maxLength ?? Infinity))
        return value
      }
      const number = Number(value)
      check(
        Number.isFinite(number) &&
          (field.type !== 'integer' || Number.isSafeInteger(number)),
      )
      check(
        number >= (field.minimum ?? -Infinity) &&
          number <= (field.maximum ?? Infinity),
      )
      return number
    },
  }
}

function prepare(kind, request) {
  let fields
  if (kind === 'acp' || kind === 'mcp') {
    const schema = request.requestedSchema
    check(
      request.mode === 'form' &&
        schema.type === 'object' &&
        text(request.message),
    )
    check(schema.properties && !Array.isArray(schema.properties))
    check(
      (schema.required ?? []).every((key) =>
        Object.hasOwn(schema.properties, key),
      ),
    )
    fields = Object.entries(schema.properties).map(([key, f]) =>
      formField(key, f, request),
    )
  } else {
    fields = request.questions.map((q) => {
      check(!q.isSecret)
      return {
        question: q.question,
        header: q.header,
        multiSelect: q.multiSelect,
        options: q.options,
        key: kind === 'codex' ? q.id : q.question,
      }
    })
  }
  check(fields.length)
  distinct(fields.map((f) => f.key))
  const questions = fields.map((field, i) => {
    check(text(field.question))
    const choices = field.options?.map(({ label, description }) => ({
      label,
      ...(text(description) ? { description } : {}),
    }))
    if (choices) distinct(choices.map((o) => o.label))
    return {
      id: 'q' + (i + 1),
      question: field.question,
      ...(text(field.header) ? { header: field.header } : {}),
      ...(text(field.detail) ? { detail: field.detail } : {}),
      ...(choices?.length ? { options: choices } : {}),
      multiSelect: field.multiSelect === true,
    }
  })
  return {
    questions,
    encode({ answers }) {
      distinct(answers.map((a) => a.id))
      const entries = []
      for (const [i, q] of questions.entries()) {
        const f = fields[i]
        const answer = answers.find((a) => a.id === q.id)
        const selected = (answer?.selected ?? []).map((label) =>
          originalLabel(q.options, label),
        )
        distinct(selected)
        check(q.multiSelect || selected.length <= 1)
        const custom = answer?.custom?.trim()
        const input = custom ? [...selected, custom] : selected
        if (!input.length) {
          check(!f.required)
          continue
        }
        let value
        if (kind === 'codex') value = { answers: input }
        if (kind === 'claude') value = input.join(', ')
        if (kind === 'grok')
          value = q.multiSelect || input.length > 1 ? input : input[0]
        if (f.convert) {
          check(q.multiSelect || input.length === 1)
          value = f.convert(input)
        }
        entries.push([f.key, value])
      }
      check(entries.length)
      const result = Object.fromEntries(entries)
      switch (kind) {
        case 'claude':
          return {
            behavior: 'allow',
            updatedInput: { questions: request.questions, answers: result },
          }
        case 'codex':
          return { answers: result }
        case 'grok':
          return { outcome: 'accepted', answers: result }
        case 'mcp':
          return { action: 'accept', content: result, _meta: null }
        case 'acp':
          return { action: 'accept', content: result }
      }
    },
  }
}

export function unanswered(kind) {
  switch (kind) {
    case 'claude':
      return {
        behavior: 'deny',
        message: '未收到用户回答，请勿代选。必要时请在回复正文中直接询问。',
      }
    case 'codex':
      return { answers: {} }
    case 'grok':
      return { outcome: 'cancelled' }
    case 'mcp':
      return { action: 'cancel', content: null, _meta: null }
    case 'acp':
      return { action: 'cancel' }
  }
}

// Only one foreground card per DSH conversation. RPC cancellation must
// withdraw even a queued card, without replying to a resolved request.
export function questionBroker(env) {
  const pending = new Map()
  let tail = Promise.resolve()
  let closed = false
  return {
    request(id, kind, params, reply) {
      if (closed || pending.has(id)) return
      const controller = new AbortController()
      pending.set(id, controller)
      const signal = env.signal
        ? AbortSignal.any([env.signal, controller.signal])
        : controller.signal
      const handle = async () => {
        if (signal.aborted) return
        let result,
          waiting = false
        try {
          const form = prepare(kind, params)
          waiting = true
          env.report?.('question', true)
          env.report?.('waiting', true)
          const answer = await env.askQuestions(form.questions, signal)
          result = form.encode(answer)
        } catch {
          // No UI, unsupported schema, dismissal and missing answers are
          // never interpreted as permission, a default, or a tool failure.
          result = unanswered(kind)
        } finally {
          if (waiting) {
            env.report?.('question', false)
            env.report?.('waiting', false)
          }
        }
        if (!signal.aborted) reply(result)
      }
      const done = tail.then(handle).finally(() => pending.delete(id))
      tail = done.catch(() => {})
      return done
    },
    cancel(id) {
      pending.get(id)?.abort()
    },
    close() {
      closed = true
      for (const controller of pending.values()) controller.abort()
    },
  }
}
