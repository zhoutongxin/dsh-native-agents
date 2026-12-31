import { agyGroups, grokInfo, levels, probe } from './capabilities.js'
import {
  statSync,
  readdirSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { executable } from './transport.js'
import { digest } from './bridge.js'
import { agents } from './adapters.js'

const exec = promisify(execFile)
const read = (path) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}
const modelFiles = new Map()
const json = (path) => {
  try {
    if (!path.endsWith('/models_cache.json')) return JSON.parse(read(path))
    const { mtimeMs, size, ino } = statSync(path)
    const stamp = [mtimeMs, size, ino].join('/')
    const last = modelFiles.get(path)
    if (last?.stamp === stamp) return last.data
    const data = JSON.parse(read(path))
    modelFiles.set(path, { stamp, data })
    return data
  } catch {
    return {}
  }
}
const valid = (id) =>
  typeof id === 'string' && /^[\w][\w./:@+\[\]-]{0,159}$/.test(id)
const cachePath = () =>
  join(
    process.env.DSH_HOME || join(homedir(), '.dsh'),
    'state',
    'native-agents',
    'capabilities.json',
  )
const cached = json(cachePath())
const fetched = new Map(Object.entries(cached)),
  pending = new Map()
export function parseGrok(output) {
  const rows = []
  for (const line of output.split(/\r?\n/)) {
    const id = line.match(/^\s*[-*]\s+(\S+)/)?.[1]
    if (valid(id) && id !== 'default') rows.push([id, id])
  }
  const current = output.match(/^Default model:\s*(\S+)/m)?.[1]
  if (rows.length && valid(current)) rows.unshift(['default', current])
  return rows
}
export function parseAgy(output) {
  return output.split(/\r?\n/).flatMap((line) => {
    const [id, label] = line.trim().split(/\t+/)
    return valid(id) && label ? [[id, label.trim()]] : []
  })
}
async function discover(path, provider) {
  if (provider === 'native-claude' || provider === 'native-codex') {
    const info = await probe(path, provider)
    if (!info) return
    fetched.set(provider, info)
  } else {
    const { stdout } = await exec(path, ['models'], {
      cwd: homedir(),
      timeout: 20000,
      maxBuffer: 1024 * 1024,
    })
    const rows =
      provider === 'native-grok' ? parseGrok(stdout) : parseAgy(stdout)
    if (!rows.length) throw Error('模型列表为空')
    fetched.set(provider, rows)
  }
  try {
    const file = cachePath()
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
    const tmp = file + '.' + process.pid + '.tmp'
    writeFileSync(
      tmp,
      JSON.stringify({ ...json(file), [provider]: fetched.get(provider) }),
      {
        mode: 0o600,
      },
    )
    renameSync(tmp, file)
  } catch {}
}

export function catalog(provider, home = homedir()) {
  const info = new Map()
  const choices = new Map([
    ['default', agents[provider].name + ' · 等待 CLI 回报'],
  ])
  let configuredEffort
  const add = (id, label = id) => {
    if (valid(id) && id !== 'default')
      choices.set(id, String(label).slice(0, 160))
  }
  if (provider === 'native-codex') {
    const dir = process.env.CODEX_HOME || join(home, '.codex')
    const config = read(join(dir, 'config.toml')).split(/^\s*\[/m)[0]
    configuredEffort = config.match(
      /^\s*model_reasoning_effort\s*=\s*["']([a-z]+)["']/m,
    )?.[1]
    const selected =
      config.match(/^\s*model\s*=\s*["']([^"']+)["']/m)?.[1] ||
      fetched.get(provider)
    if (valid(selected)) {
      choices.set('default', selected)
      add(selected)
    }
    const models = json(join(dir, 'models_cache.json')).models
    if (Array.isArray(models))
      for (const m of models)
        if (m?.visibility === 'list') {
          add(m.slug)
          const caps = {
            modelDefault: m.default_reasoning_level,
            reasoning: levels(
              m.supported_reasoning_levels?.map((x) => x.effort),
            ),
            fast: m.service_tiers?.some((t) => t.id === 'priority') || false,
          }
          if (m.context_window > 0)
            caps.context = { contextWindow: m.context_window }
          info.set(m.slug, caps)
          if (m.slug === selected)
            info.set('default', { ...caps, cliModel: selected })
        }
  }
  if (provider === 'native-claude') {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')
    const settings = json(join(dir, 'settings.json'))
    const env = settings.env || {}
    const current = env.ANTHROPIC_MODEL || settings.model
    configuredEffort = env.CLAUDE_CODE_EFFORT_LEVEL || settings.effortLevel
    const aliases = ['opus', 'sonnet', 'haiku', 'fable']
    for (const alias of aliases) {
      const key = 'ANTHROPIC_DEFAULT_' + alias.toUpperCase() + '_MODEL'
      const model = env[key]
      if (alias === 'fable' && !model) continue
      const name = env[key + '_NAME'] || model
      add(alias, valid(name) ? name + ' · ' + alias : alias)
    }
    if (valid(current) && current !== 'default') {
      if (!choices.has(current)) add(current)
      const mapped =
        env['ANTHROPIC_DEFAULT_' + current.toUpperCase() + '_MODEL']
      choices.set(
        'default',
        valid(mapped) && mapped !== current
          ? mapped + ' · ' + current
          : choices.get(current),
      )
    }
    if (Array.isArray(settings.availableModels)) {
      for (const id of settings.availableModels) add(id, choices.get(id) || id)
      for (const id of choices.keys())
        if (id !== 'default' && !settings.availableModels.includes(id))
          choices.delete(id)
    }
    const discovered = fetched.get(provider) || {}
    for (const id of choices.keys())
      info.set(id, {
        reasoning: levels(discovered[id]),
        cliModel: id === 'default' && valid(current) ? current : undefined,
      })
  }
  if (provider === 'native-grok') {
    const config =
      read(join(home, '.grok', 'config.toml'))
        .split(/^\s*\[models\]\s*$/m)[1]
        ?.split(/^\s*\[/m)[0] || ''
    const variant =
      config.match(/^\s*default\s*=\s*["']([^"']+)["']/m)?.[1] || ''
    const configured = variant.split('[')[0]
    configuredEffort =
      variant.match(/\breasoning_effort=([a-z]+)/)?.[1] ||
      config.match(/^\s*default_reasoning_effort\s*=\s*["']([a-z]+)["']/m)?.[1]
    const rows = fetched.get(provider) || []
    const models = Object.values(
      json(join(home, '.grok', 'agent-host', 'models_cache.json')).models || {},
    )
    for (const [id, label] of rows) {
      const model = id === 'default' ? label.replace(/^CLI 默认 · /, '') : id
      if (id === 'default') {
        const context =
          configured === model && variant.match(/\bcontext=(\d+[km]?)/i)?.[1]
        choices.set(id, context ? model + ' · ' + context : model)
      } else add(id, label)
      info.set(id, {
        ...grokInfo(models.find((m) => m.name === model)),
        cliModel: model,
      })
    }
  }
  if (provider === 'native-agy') {
    for (const [base, g] of agyGroups(fetched.get(provider) || [])) {
      add(base, g.name)
      const ids = Object.keys(g.variants)
      info.set(base, {
        variants: g.variants,
        reasoning:
          ids.length > 1
            ? { ...levels(ids), defaultEffort: ids[0] }
            : undefined,
      })
    }
  }
  const base = info.get('default')
  if (base?.reasoning) {
    const effort = configuredEffort || base.modelDefault
    if (base.reasoning.efforts.some((e) => e.id === effort))
      base.reasoning = { ...base.reasoning, defaultEffort: effort }
  }
  return Array.from(choices, ([id, name]) => ({
    provider,
    id,
    name:
      id !== 'default' && name === choices.get('default')
        ? name + ' · 固定'
        : name,
    inputModalities: ['text', 'image'],
    context: { contextWindow: 200000 },
    ...info.get(id),
  }))
}

// ACP doesn't mark a default in the model list. Never create a throwaway thread to probe it.
export function geminiLabel(sessionId, rows = fetched.get('native-agy') || []) {
  const dir = join(cachePath(), '..')
  const labels = new Map(rows)
  const binding = (file) => json(join(dir, file)).bindings?.['native-agy']
  const current = binding(digest(sessionId) + '.json')
  if (valid(current?.initialModel))
    return labels.get(current.initialModel) || current.initialModel
  let recent
  try {
    for (const file of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
      const entry = binding(file)
      if (
        labels.has(entry?.initialModel) &&
        (!recent || entry.updatedAt > recent.updatedAt)
      )
        recent = entry
    }
  } catch {}
  if (recent) return labels.get(recent.initialModel) + ' · 最近使用'
}

const speeds = new Map()
export function sessionSpeed(id, provider, model) {
  return speeds.get(JSON.stringify([id, provider, model]))
}
// Trigger expensive discovery only on an explicit switch, never on every global catalog refresh.
export function registerDiscovery(ctx, getStats) {
  ctx.inject?.(['webServer'], (host) =>
    host.effect(() =>
      host.webServer.register({
        kind: 'exact',
        path: '/native-agents/models',
        async handler(req, res, peer) {
          const send = (code, value) => {
            res.writeHead(code, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            })
            res.end(JSON.stringify(value))
          }
          if (peer?.principal?.kind !== 'owner')
            return send(403, { error: '需要本机用户权限' })
          const provider = new URL(
            req.url,
            'http://dsh.internal',
          ).searchParams.get('provider')
          if (req.method !== 'POST' || !Object.hasOwn(agents, provider))
            return send(400, { error: '无效的 Agent' })
          const query = new URL(req.url, 'http://dsh.internal').searchParams
          if (query.has('stats')) {
            const id = query.get('sessionId')
            if (!id || !host.sessions.get(id))
              return send(400, { error: '会话不可用' })
            return send(200, getStats(id, provider))
          }
          if (query.has('speed')) {
            const sessionId = query.get('sessionId')
            const model = query.get('model')
            const speed = query.get('speed')
            if (!sessionId || !host.sessions.get(sessionId) || !valid(model))
              return send(400, { error: '会话不可用' })
            const supported = !!catalog(provider).find((m) => m.id === model)
              ?.fast
            if (speed !== 'read') {
              if (
                !supported ||
                !['default', 'standard', 'fast'].includes(speed) ||
                req.headers['x-native-agents'] !== 'speed'
              )
                return send(400, { error: '速度设置不可用' })
              const key = JSON.stringify([sessionId, provider, model])
              if (speed === 'default') speeds.delete(key)
              else speeds.set(key, speed)
            }
            return send(200, {
              supported,
              speed: sessionSpeed(sessionId, provider, model) || 'default',
            })
          }
          const sessionId = query.get('sessionId')
          const ready = () =>
            send(200, {
              ok: true,
              gemini:
                provider === 'native-agy' &&
                sessionId &&
                host.sessions.get(sessionId)
                  ? geminiLabel(sessionId)
                  : undefined,
            })
          if (query.has('labelOnly')) return ready()
          const path = executable(agents[provider].bin)
          if (!path)
            return send(404, { error: '未找到 ' + agents[provider].bin })
          {
            try {
              if (!pending.has(provider))
                pending.set(
                  provider,
                  discover(path, provider).finally(() =>
                    pending.delete(provider),
                  ),
                )
              await pending.get(provider)
            } catch {
              if (['native-claude', 'native-codex'].includes(provider))
                return send(200, { ok: true })
              return send(503, {
                error:
                  '无法读取模型，请检查 ' +
                  agents[provider].bin +
                  ' models 和登录状态',
              })
            }
          }
          ready()
        },
      }),
    ),
  )
}

// DSH 0.4 selectModel calls saveSelection after writing the session event.
// Suppress that second write for this plugin alone. Restore the instance on disposal.
export function keepSessionLocal(service) {
  const original = service.saveSelection
  const previous = Object.getOwnPropertyDescriptor(service, 'saveSelection')
  function saveSelection(next, ...args) {
    if (Object.hasOwn(agents, next.provider)) return Promise.resolve()
    return original.call(this, next, ...args)
  }
  Object.defineProperty(service, 'saveSelection', {
    configurable: true,
    writable: true,
    value: saveSelection,
  })
  return () => {
    if (
      Object.getOwnPropertyDescriptor(service, 'saveSelection')?.value !==
      saveSelection
    )
      return
    if (previous) Object.defineProperty(service, 'saveSelection', previous)
    else delete service.saveSelection
  }
}
