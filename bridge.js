import { realpathSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'

const exec = promisify(execFile)
export const digest = (x) =>
  createHash('sha256').update(JSON.stringify(x)).digest('hex')
const providers = (globalThis[Symbol.for('dsh.native-agents.context.v1')] ??=
  new Map())

// Only explicit contributors can send data to a model. Do not forward raw DSH logs.
export function registerContextProvider(id, read) {
  if (
    !/^[a-z][a-z0-9.-]{0,63}$/.test(id) ||
    providers.has(id) ||
    typeof read !== 'function'
  )
    throw Error('无效或重复的上下文来源 ' + id)
  providers.set(id, read)
  return () => {
    if (providers.get(id) === read) providers.delete(id)
  }
}
// Typed session events must be explicitly projected into public fields by the contributor.
export function registerSessionEvents(id, types, project) {
  const allowed = new Set(types)
  if (!allowed.size || typeof project !== 'function')
    throw Error('需要事件名称和字段映射')
  return registerContextProvider(id, ({ session }) =>
    session
      .snapshotEvents()
      .filter((event) => allowed.has(event.type))
      .slice(-8)
      .map((event) => ({
        type: event.type,
        value: project(event.data, event.type),
      })),
  )
}

export function clean(data) {
  return JSON.parse(
    JSON.stringify(data, (k, v) => {
      if (
        /password|secret|token|cookie|credential|api.?key|authorization|private.?key/i.test(
          k,
        )
      )
        return undefined
      if (typeof v === 'string')
        return v
          .replace(/(Bearer\s+|\bsk-(?=[\w.-]{20,}))[\w.-]+/gi, '[已隐藏]')
          .slice(0, 2048)
      return v
    }),
  )
}
export function scope(ctx, session) {
  const policy = ctx.sandboxPolicy.resolve({ session })
  const events = session.snapshotEvents()
  const change = events.findLast(
    (e) =>
      ['workspace-root/change', 'working-directory/change'].includes(e.type) &&
      e.data?.cwd,
  )
  const cwd = realpathSync(
    change?.data.cwd || session.header.cwd || policy.workspaceRoot,
  )
  const roots = [
    ...new Set(
      (policy.additionalWritableRoots || []).map((p) => realpathSync(p)),
    ),
  ].sort()
  const readOnly = !['workspace-write', 'danger-full-access'].includes(
    policy.mode,
  )
  if (policy.workspaceRoot) {
    const root = realpathSync(policy.workspaceRoot)
    if (![root, ...roots].some((r) => cwd === r || cwd.startsWith(r + '/')))
      throw Error('当前目录超出 DSH 工作区授权范围')
  }
  const preset =
    ctx.get?.('permissionPresets')?.current(session) ??
    events.findLast((e) => e.type === 'permission/preset')?.data?.preset ??
    'unknown'
  const approvalPolicy = ctx.approval?.effectivePolicy?.(session) ?? 'unknown'
  // 'never' alone can also mean deny all prompts, including under Auto.
  const full =
    preset === 'danger-full-access' &&
    policy.mode === 'danger-full-access' &&
    approvalPolicy === 'never'
  const access = readOnly
    ? 'read-only'
    : full
      ? 'danger-full-access'
      : 'workspace-write'
  return {
    cwd,
    roots: readOnly ? [] : roots,
    readOnly,
    preset,
    approvalPolicy,
    access,
  }
}
export async function branch(dir) {
  try {
    const { stdout } = await exec(
      'git',
      ['-C', dir, 'rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'],
      { timeout: 2500 },
    )
    const [path, ref] = stdout.trim().split('\n')
    if (ref === 'HEAD')
      return {
        path,
        branch: 'detached',
        commit: (
          await exec('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], {
            timeout: 2500,
          })
        ).stdout.trim(),
      }
    return { path, branch: ref }
  } catch {
    return null
  }
}
export async function snapshot(session, env) {
  const plugins = Object.create(null)
  for (const [id, read] of providers) {
    let timer
    try {
      const result = await Promise.race([
        read({ sessionId: session.id, session, signal: env.signal }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error(id + ' 上下文读取超时')), 10000)
        }),
      ])
      if (result != null) {
        const value = clean(result)
        if (JSON.stringify(value).length > 24000)
          throw Error(id + ' 上下文过大')
        plugins[id] = value
      }
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    cwd: env.cwd,
    additionalDirectories: env.roots,
    readOnly: env.readOnly,
    preset: env.preset,
    access: env.access,
    approvalPolicy: env.approvalPolicy,
    git: await branch(env.cwd),
    plugins,
  }
}

export function monitor(ctx, session, initial, abort) {
  let busy = false
  const signature = () =>
    digest([
      scope(ctx, session),
      providers.get('workspaces')?.revision?.(session.id),
    ])
  const sig = signature()
  const {
    cwd,
    additionalDirectories: roots,
    readOnly,
    preset,
    approvalPolicy,
    access,
  } = initial
  if (
    digest(scope(ctx, session)) !==
    digest({ cwd, roots, readOnly, preset, approvalPolicy, access })
  )
    throw Error('准备任务时目录或权限发生变化，请重新发送')
  const dirs = [
    ...new Set([
      initial.cwd,
      ...(initial.plugins.workspaces || []).map((w) => w.path),
    ]),
  ]
  const expected = new Map(
    (initial.plugins.workspaces || []).map((w) => [
      w.path,
      w.branch === 'detached' ? w.commit : w.branch,
    ]),
  )
  if (initial.git)
    expected.set(initial.cwd, initial.git.commit || initial.git.branch)
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      if (sig !== signature()) throw Error('目录或权限已变化')
      for (const dir of dirs) {
        if (!expected.has(dir)) continue
        const head = await branch(dir)
        if (!head || (head.commit || head.branch) !== expected.get(dir))
          throw Error('工作区分支已变化')
      }
    } catch (err) {
      abort(new Error(err.message + '，已停止本轮，请重新发送'))
    } finally {
      busy = false
    }
  }, 2500)
  timer.unref()
  const off = ctx.on?.('session/event', (s, event) => {
    if (
      s.id === session.id &&
      ['permission/preset', 'sandbox/mode', 'approval/policy'].includes(
        event.type,
      )
    )
      abort(new Error('DSH 权限已变化，已停止原任务。请核对执行状态后再继续'))
  })
  return () => {
    clearInterval(timer)
    off?.()
  }
}
