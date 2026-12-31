import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'

export function executable(name) {
  const home = homedir()
  const dirs = [
    join(home, '.local/bin'),
    join(home, '.antigravity/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(process.env.PATH || '').split(':'),
  ]
  for (const dir of dirs.filter(isAbsolute)) {
    const path = join(dir, name)
    try {
      accessSync(path, constants.X_OK)
      return path
    } catch {}
  }
}

// One process per turn. Native session IDs, never raw transcripts, survive restarts.
export async function* connect(path, args, env, protocol) {
  const { cwd, signal } = env
  signal.throwIfAborted()
  const child = spawn(path, args, {
    cwd,
    detached: true,
    stdio: 'pipe',
    env: {
      ...process.env,
      PATH:
        process.env.PATH +
        ':/opt/homebrew/bin:/usr/local/bin:' +
        join(homedir(), '.local/bin'),
    },
  })
  let live
  try {
    live = globalThis[Symbol.for('dsh.agent-ops.live.v1')]?.({
      pid: child.pid,
      sessionId: env.sessionId,
      provider: env.provider,
      cwd,
      model: env.model,
      branch: env.branch,
    })
  } catch {}
  env.report = (type, value) => {
    try {
      env.record?.(type, value)
      live?.update(type, value)
    } catch {}
  }
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let id = 0,
    closed = false,
    error,
    notify,
    stderr = '',
    timer
  const pending = new Map(),
    chunks = []
  const wake = () => notify?.()
  const finish = (err) => {
    if (closed) return
    closed = true
    error = err
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(err || new Error('CLI 已结束'))
    }
    pending.clear()
    wake()
  }
  const send = (data) => {
    if (closed || !child.stdin.writable) return false
    // Writable.write(false) means backpressure; the data is already buffered.
    child.stdin.write(JSON.stringify(data) + '\n')
    return true
  }
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      if (closed || !child.stdin.writable)
        return reject(Object.assign(new Error('CLI 已关闭'), { notSent: true }))
      const key = ++id
      const steer = method === 'turn/steer' || method === '_x.ai/interject'
      const timeout =
        method === 'session/prompt'
          ? 0
          : steer
            ? setTimeout(() => {
                pending.delete(key)
                reject(new Error('CLI 未确认插话'))
              }, 10000)
            : setTimeout(() => finish(new Error(method + ' 超时')), 60000)
      pending.set(key, { resolve, reject, timer: timeout })
      try {
        if (!send({ jsonrpc: '2.0', id: key, method, params }))
          throw Object.assign(new Error('CLI 已关闭'), { notSent: true })
      } catch (err) {
        clearTimeout(timeout)
        pending.delete(key)
        reject(err)
      }
    })
  const io = {
    rpc,
    send,
    finish,
    emit: (text, activity = false) => {
      if (!closed && text) {
        if (!activity) env.report('output')
        else if (text.kind === 'tool' && !text.parent && text.id)
          env.record?.('toolTiming', { id: text.id, status: text.status })
        chunks.push(text)
        wake()
      }
    },
  }
  child.stderr.on('data', (s) => {
    stderr = (stderr + s).slice(-500)
  })
  child.on('error', finish)
  child.stdin.on('error', finish)
  child.on('close', (code) =>
    finish(
      new Error(
        'CLI 提前退出 (' +
          code +
          ') ' +
          stderr.replace(/(bearer|token|key)\s*[:= ]\s*\S+/gi, '$1 ***'),
      ),
    ),
  )
  const abort = () => finish(signal.reason || new Error('已取消'))
  signal.addEventListener('abort', abort, { once: true })
  try {
    const handler = protocol(io, env)
    lines.on('line', (line) => {
      if (closed || !line.trim()) return
      try {
        const m = JSON.parse(line)
        if (!m.method && pending.has(m.id)) {
          const p = pending.get(m.id)
          clearTimeout(p.timer)
          pending.delete(m.id)
          if (
            m.error &&
            env.provider === 'native-grok' &&
            /saved under sandbox profile/i.test(
              m.error.data?.message || m.error.message,
            )
          )
            p.reject(
              new Error(
                'Grok 无法跨沙箱配置恢复同一会话。已保留绑定，请切回原权限继续，或新建 DSH 会话使用新权限。',
              ),
            )
          else if (m.error) {
            // Preserve the typed refusal, never the server's raw error data.
            const info = m.error.data?.codexErrorInfo ?? m.error.data
            const turnKind = info?.activeTurnNotSteerable?.turnKind
            const refusal =
              env.provider === 'native-codex' &&
              ['review', 'compact'].includes(turnKind)
            const err = new Error(
              refusal ? 'Codex 当前回合不支持插话' : m.error.message,
            )
            err.rpcCode = m.error.code
            if (refusal)
              err.codexErrorInfo = { activeTurnNotSteerable: { turnKind } }
            p.reject(err)
          } else p.resolve(m.result)
        } else Promise.resolve(handler.message(m)).catch(finish)
      } catch (e) {
        finish(e)
      }
    })
    timer = setTimeout(
      () => finish(new Error('CLI 未响应，请检查登录状态')),
      90000,
    )
    lines.once('line', () => clearTimeout(timer))
    Promise.resolve(handler.start()).catch(finish)
    while (!closed || chunks.length) {
      if (chunks.length) yield chunks.shift()
      else
        await new Promise((r) => {
          notify = r
        })
    }
    if (error) throw error
  } finally {
    try {
      live?.close()
    } catch {}
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    finish()
    lines.close()
    child.stdin.end()
    const kill = (s) => {
      if (child.pid && child.exitCode === null && !child.signalCode)
        try {
          process.kill(-child.pid, s)
        } catch {}
    }
    kill('SIGTERM')
    setTimeout(() => kill('SIGKILL'), 1200).unref()
  }
}
