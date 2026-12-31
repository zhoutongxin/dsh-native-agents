import { connect } from './transport.js'
import { homedir } from 'node:os'

const names = {
  none: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最大',
  ultra: '超高',
  persistent: '持续',
}
export function levels(values = []) {
  const efforts = [...new Set(values)]
    .filter((id) => Object.hasOwn(names, id))
    .map((id) => ({ id, name: names[id] + ' · ' + id }))
  return efforts.length ? { efforts } : undefined
}
export function grokInfo(row) {
  const variants = (row?.variants || []).map(
    (v) => v.variantStringRepresentation || '',
  )
  const options = variants.map(
    (s) =>
      s.match(/(?:\[|,)(?:reasoning_effort|reasoning|effort)=([a-z]+)\b/)?.[1],
  )
  return {
    reasoning: levels(options),
    fast: variants.some((s) => /\bfast=true\b/.test(s)),
  }
}
export function agyGroups(rows) {
  const groups = new Map()
  for (const [id, name] of rows) {
    const level = id.match(/-(low|medium|high|xhigh|max|minimal|none)$/)?.[1]
    const base = level ? id.slice(0, -level.length - 1) : id
    const group = groups.get(base) || {
      name: level
        ? name.replace(
            /\s*\((?:low|medium|high|xhigh|max|minimal|none|extra high)\)$/i,
            '',
          )
        : name,
      variants: {},
    }
    group.variants[level || 'default'] = id
    groups.set(base, group)
  }
  return groups
}

// Read the CLI's own capabilities without generating a model turn.
export async function probe(path, provider) {
  const claude = provider === 'native-claude'
  const args = claude
    ? [
        '-p',
        '--verbose',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
      ]
    : ['app-server']
  let result
  const protocol = (io) => ({
    async start() {
      if (claude) {
        io.send({
          type: 'control_request',
          request_id: 'catalog',
          request: { subtype: 'initialize' },
        })
        return
      }
      await io.rpc('initialize', {
        clientInfo: { name: 'dsh_native_agents', version: '0.9.0' },
      })
      io.send({ method: 'initialized' })
      const models = await io.rpc('model/list', { limit: 100 })
      result = models.data.find((m) => m.isDefault)?.id
      io.finish()
    },
    message(m) {
      if (
        m.type === 'control_response' &&
        m.response?.request_id === 'catalog'
      ) {
        result = Object.fromEntries(
          (m.response.response?.models || []).map((m) => [
            m.value,
            m.supportsEffort ? m.supportedEffortLevels || [] : [],
          ]),
        )
        io.finish()
      }
    },
  })
  for await (const _ of connect(
    path,
    args,
    { cwd: homedir(), signal: AbortSignal.timeout(12000) },
    protocol,
  )) {
  }
  return result
}
