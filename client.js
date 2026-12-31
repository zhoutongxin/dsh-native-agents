window.__ModuleLoader__.load({
  id: 'dsh-native-agents',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const labels = {
      dsh: 'DSH',
      'native-codex': 'Codex',
      'native-claude': 'Claude Code',
      'native-agy': 'Gemini',
      'native-grok': 'Grok / Cursor',
    }
    function agentOf(id) {
      return Object.hasOwn(labels, id) ? id : 'dsh'
    }
    // Only filter this session's picker. Leave the shared catalog and other sessions intact.
    function bindPicker(directory, gemini, resync) {
      const store = directory.store
      function sync() {
        const state = store.getSnapshot()
        const agent = agentOf(state.current?.provider)
        const visible = (g) => agentOf(g.id) === agent
        const label = agent === 'native-agy' && gemini.current
        const update =
          label &&
          state.groups.some(
            (g) =>
              visible(g) &&
              g.models.some((m) => m.id === 'default' && m.name !== label),
          )
        if (
          !update &&
          state.groups.every(visible) &&
          state.failures.every(visible)
        )
          return
        store.set({
          ...state,
          groups: state.groups.filter(visible).map((g) =>
            update
              ? {
                  ...g,
                  models: g.models.map((m) =>
                    m.id === 'default' ? { ...m, name: label } : m,
                  ),
                }
              : g,
          ),
          failures: state.failures.filter(visible),
        })
      }
      resync.current = sync
      const off = store.subscribe(sync)
      sync()
      return () => {
        resync.current = null
        off()
        directory.syncInputs?.()
      }
    }
    function remember(sessionId, current) {
      if (!current || agentOf(current.provider) !== 'dsh') return
      try {
        sessionStorage.setItem(
          'native-agents:last:' + sessionId,
          JSON.stringify(current),
        )
      } catch {}
    }
    function restore(sessionId, catalog) {
      let last
      try {
        last = JSON.parse(
          sessionStorage.getItem('native-agents:last:' + sessionId),
        )
      } catch {}
      for (const choice of [last, catalog.default]) {
        if (
          choice &&
          agentOf(choice.provider) === 'dsh' &&
          catalog.groups.some(
            (g) =>
              g.id === choice.provider &&
              g.models.some((m) => m.id === choice.model),
          )
        )
          return choice
      }
      const first = catalog.groups.find(
        (g) => agentOf(g.id) === 'dsh' && g.models.length,
      )
      if (!first) throw Error('没有可用的 DSH 模型')
      return { provider: first.id, model: first.models[0].id }
    }
    const compact = (n) =>
      new Intl.NumberFormat('en', {
        notation: 'compact',
        maximumSignificantDigits: 3,
      }).format(n)
    // Locate the process block on the same assistant step. No secondary
    // transcript cache, HTML injection, or execution of CLI tools in DSH.
    function nativeRows(raw) {
      const rows = new Map()
      let row, field, delimiter
      for (const line of raw.split('\n')) {
        if (delimiter) {
          if (line === delimiter) {
            delimiter = null
            continue
          }
          row[field].push(line)
          continue
        }
        const heading =
          /^\*\*#(\d+) (?:子任务 #(\d+) · )?(.+?) · (运行中|转入后台|完成|失败|未确认)(?: · 退出码 (-?\d+))?\*\* `([^`]+)`(?: <!--dsh-child:([a-f0-9]{24}|local)-->)?$/.exec(
            line,
          )
        if (heading) {
          const [, id, parent, kind, state, exit, title, ref] = heading
          row = {
            id,
            parent,
            agent: kind === '子 Agent' || kind === '上轮子 Agent',
            previous:
              kind === '上轮子 Agent' ||
              (kind === '子 Agent' &&
                !ref &&
                title.startsWith('上轮未完成 · ')),
            ref,
            state,
            exit,
            title,
            sh: [],
            text: [],
            diff: [],
          }
          rows.set(id, row)
          continue
        }
        const fence = /^(`{3,})(sh|text|diff)$/.exec(line)
        if (row && fence) {
          delimiter = fence[1]
          field = fence[2]
        }
      }
      for (const r of rows.values()) {
        // An older plugin stored a placeholder instead of the discarded text.
        for (const field of ['sh', 'text', 'diff']) {
          if (
            r[field].length === 1 &&
            r[field][0] === '（本轮详情达到展示上限）'
          ) {
            r[field] = []
            r.legacy = true
          }
        }
      }
      return [...rows.values()]
    }
    // One native call can span many text and process blocks. Resolve the
    // latest event at the original position and keep siblings separate.
    const parsedRuns = new WeakMap(),
      stepRuns = new WeakMap()
    function groupedRuns(blocks) {
      if (stepRuns.has(blocks)) return stepRuns.get(blocks)
      const rows = new Map(),
        groups = new Map()
      for (let i = 1; i < blocks.length; i++) {
        const anchor = blocks[i - 1],
          block = blocks[i]
        if (
          block?.kind !== 'reasoning' ||
          anchor?.kind !== 'text' ||
          !/^\s*```dsh-native-run [a-f0-9-]{36}\n/.test(anchor.text)
        )
          continue
        let entries = parsedRuns.get(block)
        if (!entries) {
          entries = nativeRows(block.text || '')
          parsedRuns.set(block, entries)
        }
        for (const entry of entries) {
          const old = rows.get(entry.id)
          rows.set(entry.id, { ...entry, index: old?.index ?? i, children: [] })
        }
      }
      let panel
      for (const row of rows.values()) {
        const parent = rows.get(row.parent)
        if (parent?.agent && parent !== row) {
          // A malformed or circular parent reference must not break the view.
          let depth = 0,
            ancestor = parent
          while (ancestor && ancestor !== row && depth++ < 12)
            ancestor = rows.get(ancestor.parent)
          if (!ancestor) {
            parent.children.push(row)
            continue
          }
        }
        let list = groups.get(row.index)
        if (!list) {
          list = []
          groups.set(row.index, list)
        }
        if (row.agent) {
          if (!panel) {
            panel = { agents: [], id: 'agents' }
            list.push(panel)
          }
          panel.agents.push(row)
        } else list.push(row)
      }
      stepRuns.set(blocks, groups)
      return groups
    }
    const mutedText = 'var(--dsw-alias-label-secondary)'
    const childStyles = `
    .dsh-child-row{display:grid;grid-template-columns:14px minmax(0,1fr) auto auto;align-items:center;gap:9px;
      text-align:left;cursor:pointer;border:0;border-radius:7px;background:none;width:100%;font:inherit;color:inherit;padding:8px 6px}
    .dsh-child-row:hover,.dsh-child-control:hover{background:var(--dsw-alias-bg-layer-2,#8892a515)}
    .dsh-child-row small{font-size:12px;overflow:hidden;text-overflow:ellipsis;display:block;white-space:nowrap;color:var(--dsw-alias-label-secondary,#767f91);margin-top:1px}
    .dsh-child-control{color:inherit;font:inherit;padding:4px 8px;border-radius:6px;border:0;background:none;cursor:pointer}
    .dsh-child-sheet{position:fixed;margin:auto;inset:0;padding:0;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,#8892a53a);
      color:var(--dsw-alias-label-primary,#1a1f28);background:var(--dsw-alias-bg-base,#fff);box-shadow:0 12px 56px #10182824;
      width:min(760px,94vw);max-height:88vh;font:13px/1.6 -apple-system,BlinkMacSystemFont,sans-serif;white-space:normal}
    .dsh-child-sheet::backdrop{background:#11182750}
    .dsh-child-sheet[open]{display:flex;flex-direction:column;overflow:hidden}
    .dsh-child-sheet button:focus-visible,.dsh-child-row:focus-visible{outline:2px solid #4583ed}
    .dsh-child-section{border-bottom:1px solid var(--dsw-alias-border-l2,#8892a535);padding:16px 22px}
    .dsh-child-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .dsh-child-tools{font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace}
    .dsh-child-link{font-size:12px;color:var(--dsw-alias-label-secondary,#707987);white-space:nowrap}
    /* Follow DSH's task panel in both the main and embedded composer stacks. */
    .dsh-child-pin{
      --pin-inset:calc(4 * var(--dsh-composer-dock-inset,8px));
      --pin-muted:var(--dsw-alias-label-tertiary,#858c97);
      --dsw-elevation-stroke-color:var(--dsw-alias-border-l1);
      container-type:inline-size;box-sizing:border-box;flex:none;min-width:0;overflow:hidden;margin:0 auto;
      width:calc(100% - 2 * var(--dsh-composer-side-clearance,16px) - var(--pin-inset));
      max-width:calc(var(--dsh-composer-card-max-width,912px) - var(--pin-inset));
      padding:6px 12px;border:0;border-radius:var(--dsw-radius-lg,12px);
      font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,inherit);
      background:var(--dsw-specific-menu,#8881);backdrop-filter:var(--dsw-menu-backdrop-filter,none);
      box-shadow:var(--dsw-elevation-panel,0 0 0 1px #8892a51c,0 2px 10px #10182808)}
    .dsh-child-head{display:flex;align-items:center;text-align:left;gap:10px;width:100%;
      padding:0;font:inherit;line-height:24px;color:var(--pin-muted);cursor:pointer;border:0;background:none}
    .dsh-child-head strong{flex:none;font-weight:500;color:var(--dsw-alias-label-primary,#383e47)}
    .dsh-child-head span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
    .dsh-child-head svg{flex:none}
    .dsh-child-list{overflow-y:auto;max-height:clamp(84px,25vh,168px);overscroll-behavior:contain;margin-top:4px}
    .dsh-child-pin .dsh-child-row{box-sizing:border-box;grid-template-columns:16px minmax(0,1fr) auto 16px;
      padding:4px 0;gap:10px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#565e69)}
    .dsh-child-pin .dsh-child-row:hover{background:var(--dsw-alias-interactive-bg-hover,#8892a511)}
    .dsh-child-pin .dsh-child-row>span:first-child{display:grid;place-items:center;font-size:11px}
    .dsh-child-pin .dsh-child-row strong{font-weight:400;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .dsh-child-pin .dsh-child-row small{margin:0 0 0 auto;white-space:nowrap;flex-shrink:0;color:var(--pin-muted)}
    .dsh-child-pin .dsh-child-row svg{color:var(--pin-muted)}
    .dsh-child-head:focus-visible,.dsh-child-pin .dsh-child-row:focus-visible{outline:2px solid #4583ed;outline-offset:-2px}
    @container(max-width:510px){.dsh-child-pin .dsh-child-row small{display:none}}
    @media(max-width:480px){.dsh-child-link{font-size:0}.dsh-child-link:after{content:"›";font-size:16px}.dsh-child-section{padding:12px}}
    `
    const childTitle = (row) => row.title.replace(/^上轮未完成 · /, '')
    const uncertain = (row) =>
      !row.ref &&
      row.state === '完成' &&
      !row.children.length &&
      !row.text.length
    function childState(row, running) {
      if (row.previous) return ['上轮中断', mutedText, '○']
      if (uncertain(row)) return ['结果未确认', mutedText, '○']
      if (row.state === '失败') return ['失败', '#d84a42', '✗']
      if (row.state === '完成') return ['已完成', '#059669', '✓']
      if (running)
        return [
          row.state === '转入后台' ? '后台运行中' : '运行中',
          '#4583ed',
          '●',
        ]
      return [
        row.state === '转入后台' ? '已转后台 · 结果未确认' : '未确认',
        mutedText,
        '○',
      ]
    }
    function pinIcon(path, size = 16) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.35,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: path }),
      )
    }
    function AgentEntry({ row, running, inspect, compact }) {
      const [state, color, icon] = childState(row, running)
      const tools = row.children.filter((r) => !r.agent)
      const note = row.text.join(' ').trim()
      const latest = tools.at(-1)?.title
      const summary =
        (running && ['运行中', '后台运行中'].includes(state) && latest) ||
        note ||
        latest
      const count =
        tools.length > 0 &&
        !/^\d+ 次工具调用/.test(summary || '') &&
        tools.length + ' 次工具调用'
      const subtitle = [count, summary].filter(Boolean).join(' · ')
      return h(
        'button',
        {
          className: 'dsh-child-row',
          type: 'button',
          'aria-haspopup': 'dialog',
          onClick: () => inspect(row.id),
        },
        h('span', { style: { color, alignSelf: 'start' } }, icon),
        h(
          'span',
          {
            style: compact
              ? { minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 }
              : { minWidth: 0 },
          },
          h('strong', { style: { overflowWrap: 'anywhere' } }, childTitle(row)),
          compact
            ? tools.length > 0 && h('small', null, tools.length + ' 次工具调用')
            : subtitle && h('small', null, subtitle),
        ),
        h(
          'span',
          { style: { color, whiteSpace: 'nowrap', fontSize: 12 } },
          state,
        ),
        compact
          ? pinIcon('M6 3.5 10.5 8 6 12.5', 13)
          : h('span', { className: 'dsh-child-link' }, '详情 ›'),
      )
    }
    function ChildDetail({ row, running, sessionId, anchor, inspect }) {
      const [record, setRecord] = React.useState(null)
      const [loading, setLoading] = React.useState(false)
      const [page, setPage] = React.useState(null)
      const [reload, refresh] = React.useState(0)
      const localTools = row.children.filter((r) => !r.agent)
      const needsTools = !localTools.length
      const [state, color] = childState(row, running)
      const active =
        running && !row.previous && row.state !== '完成' && row.state !== '失败'
      const canLookup = sessionId && row.ref !== 'local' && (row.ref || anchor)
      React.useEffect(() => {
        if (!canLookup) return
        const controller = new AbortController()
        const url = new URL('native-agents/child', document.baseURI)
        url.search = new URLSearchParams({
          sessionId,
          anchor,
          serial: row.id,
          ref: row.ref || '',
          tools: needsTools ? '1' : '0',
        })
        setLoading(true)
        fetch(url.href, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'x-native-agents': 'child' },
          signal: controller.signal,
        })
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (!controller.signal.aborted) setRecord(data)
          })
          .catch(() => {})
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false)
          })
        return () => controller.abort()
      }, [
        sessionId,
        row.ref,
        row.id,
        anchor,
        needsTools,
        state,
        reload,
        canLookup,
      ])
      const tools = needsTools ? record?.tools || [] : localTools
      const replies = record?.replies || []
      const tab = page || (!active && replies.length ? 'reply' : 'tools')
      const muted = { color: mutedText, fontSize: 12 }
      const time = (ms) =>
        new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
      const button = (name, key) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-child-control',
            'aria-pressed': key === tab,
            onClick: () => setPage(key),
            style: {
              color: key === tab ? '#3976df' : mutedText,
              fontWeight: key === tab ? 600 : 400,
              background: key === tab ? '#4583ed14' : undefined,
            },
          },
          name,
        )
      const note = row.text.join('\n')
      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'dsh-child-section' },
          h(
            'div',
            { className: 'dsh-child-actions' },
            h(
              'strong',
              { style: { fontSize: 16, overflowWrap: 'anywhere', flex: 1 } },
              childTitle(row),
            ),
            h('span', { style: { color } }, state),
          ),
          note &&
            h(
              'div',
              { style: { ...muted, marginTop: 6, overflowWrap: 'anywhere' } },
              note,
            ),
          h(
            'div',
            { className: 'dsh-child-actions', style: { marginTop: 12 } },
            button('执行记录 · ' + tools.length, 'tools'),
            button('子 Agent 回复 · ' + replies.length, 'reply'),
            h('span', { style: { flex: 1 } }),
            record &&
              h('span', { style: muted }, '最近活动 ' + time(record.last)),
            canLookup &&
              h(
                'button',
                {
                  className: 'dsh-child-control',
                  type: 'button',
                  disabled: loading,
                  onClick: () => refresh((n) => n + 1),
                },
                loading ? '读取中…' : '刷新',
              ),
          ),
        ),
        h(
          'div',
          {
            key: tab,
            className: 'dsh-child-section',
            style: {
              overflowY: 'auto',
              overscrollBehavior: 'contain',
              border: 0,
              minHeight: 104,
            },
          },
          row.children
            .filter((r) => r.agent)
            .map((r) =>
              h(AgentEntry, { key: r.id, row: r, running: active, inspect }),
            ),
          tab === 'reply'
            ? replies.length
              ? replies.map((reply, i) =>
                  h(
                    'div',
                    { key: i, style: { marginBottom: 14 } },
                    h(
                      'div',
                      { style: muted },
                      (reply.final ? '最终回复' : '进度更新') +
                        ' · ' +
                        time(reply.time),
                    ),
                    h(
                      'div',
                      {
                        style: {
                          whiteSpace: 'pre-wrap',
                          overflowWrap: 'anywhere',
                          marginTop: 5,
                          fontSize: 14,
                        },
                      },
                      reply.text,
                    ),
                  ),
                )
              : h(
                  'span',
                  { style: muted },
                  loading
                    ? '正在读取回复…'
                    : active
                      ? '尚未收到子 Agent 的公开回复。'
                      : '没有可单独查看的子 Agent 回复。',
                )
            : tools.length
              ? h(
                  'div',
                  { className: 'dsh-child-tools' },
                  tools.map((r) =>
                    h(ToolEntry, { key: r.id, row: r, running: active }),
                  ),
                )
              : h(
                  'span',
                  { style: muted },
                  loading
                    ? '正在读取执行记录…'
                    : active
                      ? '等待子 Agent 的第一条工具记录…'
                      : '没有可用的工具记录。',
                ),
          record &&
            !record.final &&
            !active &&
            h(
              'div',
              { style: { ...muted, marginTop: 12 } },
              '这份本地记录没有最终回复。',
            ),
        ),
      )
    }
    function ChildDialog({
      rows,
      selected,
      inspect,
      running,
      sessionId,
      anchor,
    }) {
      const dialog = React.useRef(null)
      const position = rows.findIndex((r) => r.id === selected)
      const row = rows[position]
      React.useEffect(() => {
        const el = dialog.current
        if (!el) return
        el.showModal()
        return () => el.close()
      }, [])
      const close = () => inspect(null)
      const control = (label, fn, title) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-child-control',
            onClick: fn,
            'aria-label': title,
            title,
          },
          label,
        )
      return h(
        'dialog',
        {
          className: 'dsh-child-sheet',
          ref: dialog,
          'aria-label': '子 Agent 详情',
          onCancel: close,
          onClick: (e) => {
            if (e.target === dialog.current) close()
          },
        },
        h(
          'div',
          {
            className: 'dsh-child-section dsh-child-actions',
            style: { paddingTop: 9, paddingBottom: 9 },
          },
          h('strong', null, '子 Agent 详情'),
          h('span', { style: { flex: 1 } }),
          rows.length > 1 &&
            control(
              '‹',
              () =>
                inspect(rows[(position + rows.length - 1) % rows.length].id),
              '上一个子 Agent',
            ),
          h(
            'span',
            { style: { color: mutedText, fontSize: 12 } },
            position + 1 + ' / ' + rows.length,
          ),
          rows.length > 1 &&
            control(
              '›',
              () => inspect(rows[(position + 1) % rows.length].id),
              '下一个子 Agent',
            ),
          control('关闭 ×', close, '关闭详情'),
        ),
        row &&
          h(ChildDetail, {
            key: row.id,
            row,
            inspect,
            running,
            sessionId,
            anchor,
          }),
      )
    }
    function AgentGroup({ row, running, sessionId, anchor, onDismiss, pin }) {
      const [local, select] = React.useState(null)
      const [collapsed, collapse] = React.useState(false)
      const selected = pin ? pin.selected : local
      const inspect =
        pin?.inspect ||
        ((id) => (id === null && onDismiss ? onDismiss() : select(id)))
      const all = [...row.agents]
      for (const agent of all)
        for (const r of agent.children) if (r.agent) all.push(r)
      const current = all.filter((a) => !a.previous)
      const previous = all.filter((a) => a.previous)
      const done = current.filter(
        (a) => a.state === '完成' && !uncertain(a),
      ).length
      const failed = current.filter((a) => a.state === '失败').length
      const rest = current.length - done - failed
      const entry = (a) =>
        h(AgentEntry, { key: a.id, row: a, running, inspect, compact: !!pin })
      const rows = previous.some((r) => r.id === selected) ? previous : current
      if (onDismiss) {
        const first =
          rows.find((a) => !['完成', '失败'].includes(a.state)) || rows[0]
        return first
          ? h(
              React.Fragment,
              null,
              h('style', null, childStyles),
              h(ChildDialog, {
                rows,
                selected: selected ?? first.id,
                inspect,
                running,
                sessionId,
                anchor,
              }),
            )
          : null
      }
      const summary = [
        rest > 0 && rest + (running ? ' 运行中' : ' 未确认'),
        done > 0 && done + ' 已完成',
        failed > 0 && failed + ' 失败',
      ]
        .filter(Boolean)
        .join(' · ')
      const dialog =
        selected != null &&
        rows.some((a) => a.id === selected) &&
        h(ChildDialog, { rows, selected, inspect, running, sessionId, anchor })
      if (pin) {
        const visible = pin.active && running && rest > 0
        if (!visible && !dialog) return null
        return h(
          React.Fragment,
          null,
          h('style', null, childStyles),
          visible &&
            h(
              'section',
              { className: 'dsh-child-pin', 'aria-label': '当前子 Agent' },
              h(
                'button',
                {
                  className: 'dsh-child-head',
                  type: 'button',
                  'aria-expanded': !collapsed,
                  onClick: () => collapse(!collapsed),
                },
                pinIcon(
                  'M5.5 2.5h5v3h-5zM1.5 10.5h4v3h-4zM10.5 10.5h4v3h-4zM8 5.5V8m-4.5 2.5V8h9v2.5',
                ),
                h('strong', null, '子 Agent'),
                h('span', null, summary),
                pinIcon(
                  collapsed ? 'M3.5 10 8 5.5 12.5 10' : 'M3.5 6 8 10.5 12.5 6',
                  14,
                ),
              ),
              !collapsed &&
                h('div', { className: 'dsh-child-list' }, current.map(entry)),
            ),
          dialog,
        )
      }
      return h(
        'section',
        {
          'aria-label': '子 Agent 执行进度',
          style: { margin: '14px 0', padding: '4px 0' },
        },
        h('style', null, childStyles),
        !!current.length &&
          h(
            'div',
            {
              className: 'dsh-child-actions',
              style: { gap: 12, marginBottom: 3 },
            },
            h('strong', null, '子 Agent · ' + current.length),
            h('span', { style: { fontSize: 12, color: mutedText } }, summary),
          ),
        row.agents.filter((r) => !r.previous).map(entry),
        !!previous.length &&
          h(
            'details',
            { style: { marginTop: 8 } },
            h(
              'summary',
              { style: { fontSize: 12, cursor: 'pointer', color: mutedText } },
              '上轮中断的子 Agent · ' + previous.length,
            ),
            previous.map(entry),
          ),
        dialog,
      )
    }
    function ToolEntry({ row, running }) {
      const [open, setOpen] = React.useState(false)
      const [shownCount, setShownCount] = React.useState(120)
      const failed = row.state === '失败'
      const busy = (row.state === '运行中' || row.state === '未确认') && running
      const color = failed
        ? '#d84a42'
        : busy
          ? '#4583ed'
          : row.state === '完成'
            ? '#059669'
            : '#92959d'
      const command = row.sh.join('\n')
      const title = open && command ? 'Bash(' + command + ')' : row.title
      const lines = row.text.concat(row.diff)
      if (row.state === '转入后台') lines.unshift('转入后台')
      if (row.legacy && !lines.length) lines.push('旧记录未保存详情')
      if (!lines.length || failed)
        lines.push(
          row.exit != null
            ? '退出码 ' + row.exit
            : busy
              ? '执行中…'
              : row.state === '运行中'
                ? '未确认'
                : row.state,
        )
      const shown = lines
        .slice(0, 3)
        .map((x) => (x.length > 150 ? x.slice(0, 150) + '…' : x))
      const extra = lines.length - shown.length
      const showMore =
        extra > 0 ||
        shown.some((x, i) => x !== lines[i]) ||
        !!(command && row.title !== 'Bash(' + command + ')')
      const button = {
        font: 'inherit',
        textAlign: 'left',
        color: 'inherit',
        padding: 0,
        margin: 0,
        border: 0,
        background: 'none',
        cursor: 'pointer',
      }
      const muted = 'var(--dsw-alias-label-secondary)'
      const label = h(
        React.Fragment,
        null,
        h('strong', null, title.split('(')[0]),
        title.includes('(') ? title.slice(title.indexOf('(')) : '',
      )
      return h(
        'div',
        {
          style: {
            display: 'grid',
            gridTemplateColumns: '16px minmax(0,1fr)',
            margin: '12px 0',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
          },
        },
        h(
          'span',
          { title: row.state, style: { color, fontSize: 13 } },
          failed ? '✗' : '●',
        ),
        h(
          'div',
          null,
          showMore
            ? h(
                'button',
                {
                  type: 'button',
                  style: {
                    ...button,
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    maxWidth: '100%',
                  },
                  'aria-expanded': open,
                  onClick: () => setOpen(!open),
                },
                label,
              )
            : label,
          h(
            'div',
            {
              style: {
                display: 'grid',
                gridTemplateColumns: '21px minmax(0,1fr)',
                marginTop: 2,
              },
            },
            h('span', { style: { color: muted } }, '⎿'),
            h(
              'div',
              null,
              ...(open ? lines.slice(0, shownCount) : shown).map((line, i) =>
                h(
                  'div',
                  {
                    key: i,
                    style: {
                      color:
                        i >= row.text.length &&
                        row.diff.length &&
                        line.startsWith('+')
                          ? '#059669'
                          : i >= row.text.length &&
                              row.diff.length &&
                              line.startsWith('-')
                            ? '#d84a42'
                            : failed
                              ? 'var(--dsw-alias-state-error-primary)'
                              : undefined,
                    },
                  },
                  line || ' ',
                ),
              ),
              open &&
                lines.length > shownCount &&
                h(
                  'button',
                  {
                    type: 'button',
                    style: { ...button, color: muted, marginRight: 12 },
                    onClick: () => setShownCount((n) => n + 120),
                  },
                  '再显示 ' +
                    Math.min(120, lines.length - shownCount) +
                    ' 行（剩余 ' +
                    (lines.length - shownCount) +
                    ' 行）',
                ),
              showMore &&
                h(
                  'button',
                  {
                    type: 'button',
                    style: { ...button, color: muted },
                    'aria-expanded': open,
                    onClick: () => setOpen(!open),
                  },
                  open
                    ? '收起'
                    : extra
                      ? '… 另 ' + extra + ' 行，展开'
                      : '… 展开详情',
                ),
            ),
          ),
        ),
      )
    }
    function InlineRun({ chat, meta, children, sessionId, onDismiss, pin }) {
      const anchor = '\x60\x60\x60dsh-native-run ' + meta + '\n'
      function locate() {
        if (!chat || !/^[a-f0-9-]{36}$/.test(meta)) return
        const nodes = chat.getSnapshot()?.nodes
        if (!nodes) return
        for (const node of nodes.values()) {
          if (node.kind !== 'assistant-step') continue
          const i = node.data.blocks.findIndex(
            (b) => b?.kind === 'text' && b.text.trimStart().startsWith(anchor),
          )
          if (i >= 0) return { source: nodes.source(node.key), index: i + 1 }
        }
      }
      const binding = React.useMemo(locate, [chat, meta])
      const node = React.useSyncExternalStore(
        (fn) =>
          binding
            ? binding.source.subscribe(fn)
            : chat?.subscribe?.(fn) || (() => {}),
        () => (binding || locate())?.source.getSnapshot(),
      )
      const blocks = node?.data.blocks
      if (!blocks) return children
      // DSH may remove empty blocks before this anchor on interruption.
      const matches = (b) =>
        b?.kind === 'text' && b.text.trimStart().startsWith(anchor)
      const index =
        binding && matches(blocks[binding.index - 1])
          ? binding.index
          : blocks.findIndex(matches) + 1
      if (!index) return children
      const rows = groupedRuns(blocks).get(index)
      if (onDismiss || pin) {
        const panel = rows?.find((r) => r.agents)
        return panel
          ? h(AgentGroup, {
              row: panel,
              sessionId,
              anchor: meta,
              onDismiss,
              pin,
              running: node.data.status === 'running',
            })
          : children
      }
      if (!rows?.length && blocks[index]?.kind === 'reasoning') return null
      if (!rows?.length)
        return h(
          'span',
          { style: { color: 'var(--dsw-alias-label-secondary)' } },
          '执行过程',
        )
      return h(
        'div',
        {
          'aria-label': '工具执行记录',
          style: {
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            fontSize: 13,
            lineHeight: 1.55,
          },
        },
        ...rows.map((row) =>
          h(row.agents ? AgentGroup : ToolEntry, {
            key: row.id,
            row,
            sessionId,
            anchor: meta,
            running: node.data.status === 'running',
          }),
        ),
      )
    }
    // The input card and the footer share a single session-scoped poll.
    function pollStats(provider, sessionId, set) {
      const controller = new AbortController()
      let timer
      const url = new URL('native-agents/models', document.baseURI)
      url.search = new URLSearchParams({ provider, sessionId, stats: '1' })
      async function refresh() {
        if (controller.signal.aborted) return
        let ms = 5000
        try {
          if (!document.hidden) {
            const response = await fetch(url.href, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: '{}',
              signal: controller.signal,
            })
            if (!response.ok) throw Error()
            const value = await response.json()
            if (controller.signal.aborted) return
            set(value)
            ms = value.loading ? 250 : value.active ? 1800 : 4000
            if (
              value.active &&
              (value.steering?.sending ||
                value.steering?.replacing ||
                value.steering?.queued)
            )
              ms = Math.min(ms, 500)
          }
        } catch {
          if (!controller.signal.aborted) set({ error: true })
        }
        if (!controller.signal.aborted) timer = setTimeout(refresh, ms)
      }
      refresh()
      return () => {
        controller.abort()
        clearTimeout(timer)
      }
    }
    const statsFeeds = new Map()
    function useStats(provider, sessionId) {
      const [data, set] = React.useState(null)
      React.useEffect(() => {
        const key = JSON.stringify([provider, sessionId])
        let feed = statsFeeds.get(key)
        if (!feed) {
          feed = { listeners: new Set(), value: null }
          feed.stop = pollStats(provider, sessionId, (next) => {
            feed.value = next
            for (const notify of feed.listeners) notify(next)
          })
          statsFeeds.set(key, feed)
        }
        feed.listeners.add(set)
        set(feed.value)
        return () => {
          feed.listeners.delete(set)
          if (!feed.listeners.size) {
            feed.stop()
            statsFeeds.delete(key)
          }
        }
      }, [provider, sessionId])
      return data
    }
    function PinnedAgents({ provider, sessionId, chat }) {
      const [detail, open] = React.useState(null)
      const stats = useStats(provider, sessionId)
      const active = stats?.active && stats.agentAnchor
      // Finishing the last worker hides the list, not an open detail dialog.
      const anchor = detail?.anchor || active
      if (!anchor) return null
      return h(InlineRun, {
        key: anchor,
        meta: anchor,
        chat,
        sessionId,
        pin: {
          active: anchor === active,
          selected: detail?.id,
          inspect: (id) => open(id == null ? null : { id, anchor }),
        },
      })
    }
    function NativeDock({ provider, sessionId, chat }) {
      const [detail, showDetail] = React.useState(null)
      const data = useStats(provider, sessionId)
      const [all, toggle] = React.useState(false)
      const x = data || {}
      const name = labels[provider]
      const total = x.input == null ? null : x.input + x.output
      const pct = (a, b) => ((100 * a) / b).toFixed(1).replace(/\.0$/, '') + '%'
      const item = (text, title) =>
        h('span', { title, style: { whiteSpace: 'nowrap' } }, text)
      const css =
        '[data-composer-dock]:has([data-native-meter]) :is([data-composer-stat="activity"],[data-composer-stat="usage"],span[style*="--dsh-context-"]){display:none!important}'
      return h(
        'span',
        {
          'data-native-meter': all ? undefined : provider,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            minWidth: 0,
            gap: 12,
            fontSize: 12,
            color: 'var(--dsw-alias-label-secondary)',
            fontVariantNumeric: 'tabular-nums',
          },
        },
        !all && h('style', null, css),
        detail &&
          h(
            InlineRun,
            {
              meta: detail,
              chat,
              sessionId,
              onDismiss: () => showDetail(null),
            },
            h(
              'button',
              { type: 'button', onClick: () => showDetail(null) },
              '本轮记录尚未加载 ×',
            ),
          ),
        h(
          'button',
          {
            type: 'button',
            onClick: () => toggle(!all),
            title: all
              ? '查看 ' + name + ' 原生会话统计'
              : '切换到 DSH 整个会话的统计',
            style: {
              font: 'inherit',
              color: 'inherit',
              background: 'transparent',
              border: 0,
              cursor: 'pointer',
              padding: '0 2px',
              whiteSpace: 'nowrap',
            },
          },
          (all ? 'DSH 总计' : name) + ' ⇄',
        ),
        !all &&
          h(
            'span',
            {
              style: {
                display: 'inline-flex',
                gap: 14,
                overflowX: 'auto',
                scrollbarWidth: 'none',
                alignItems: 'center',
              },
            },
            !data || x.error
              ? item(x.error ? '统计暂不可用' : '读取中…')
              : h(
                  React.Fragment,
                  null,
                  x.agents &&
                    x.agentAnchor &&
                    h(
                      'button',
                      {
                        type: 'button',
                        title: '查看子 Agent 详情（已结束 / 总数）',
                        'aria-haspopup': 'dialog',
                        onClick: () => showDetail(x.agentAnchor),
                        style: {
                          whiteSpace: 'nowrap',
                          font: 'inherit',
                          cursor: 'pointer',
                          color: 'var(--dsw-alias-accent-primary,#497bd6)',
                          border: 0,
                          padding: 0,
                          background: 'none',
                        },
                      },
                      (x.active ? '' : '上轮 ') +
                        '子 Agent ' +
                        (x.agents.completed + x.agents.failed) +
                        '/' +
                        x.agents.total +
                        (x.agents.failed
                          ? ' · ' + x.agents.failed + ' 失败'
                          : '') +
                        (!x.active &&
                        x.agents.total > x.agents.completed + x.agents.failed
                          ? ' · 有结果未确认'
                          : ''),
                      ' ›',
                    ),
                  x.steering &&
                    item(
                      '插话 · ' +
                        Object.entries({
                          sending:
                            provider === 'native-agy'
                              ? '已发送，等 Gemini 回执'
                              : '等待回执',
                          replacing: '正在切换回合',
                          accepted:
                            {
                              'native-claude': '已带入请求',
                              'native-codex': '当前回合已接收',
                              'native-agy': 'Gemini 已回执',
                              'native-grok': 'Grok 已接收',
                            }[provider] || '已接收',
                          queued:
                            provider === 'native-claude'
                              ? '已优先发送'
                              : '已进入原生队列',
                          unknown: '送达未确认，未重发',
                          rejected: '转下一步',
                          deferred: '留待下一步',
                        })
                          .filter(([key]) => x.steering[key] > 0)
                          .map(([key, label]) => label + ' ' + x.steering[key])
                          .join(' · '),
                      x.steering.unknown
                        ? 'CLI 没有确认收到补充，请核对执行结果后再决定是否重发'
                        : provider === 'native-claude' && x.steering.queued
                          ? '消息已优先发给 Claude，当前工具可能需要先收尾。收到模型请求回执后将显示“已带入请求”'
                          : '原生 Agent 的接收状态，已接收不代表操作已完成',
                    ),
                  (x.active || x.turns != null || x.tools != null) &&
                    item(
                      [
                        x.active ? (x.question ? '等待你回答' : '运行中') : '',
                        x.turns != null ? x.turns + ' 轮' : '',
                        x.tools != null ? x.tools + ' 次工具调用' : '',
                      ]
                        .filter(Boolean)
                        .join(' · '),
                      '本插件升级后记录的已结束轮次与工具调用次数',
                    ),
                  x.speed != null &&
                    item(
                      '≈ ' + x.speed + ' tok/s',
                      '上一轮输出 Token ÷ 整轮耗时，含工具执行',
                    ),
                  item(
                    total == null
                      ? x.loading
                        ? '读取用量中…'
                        : '用量未上报'
                      : compact(total) + ' tok',
                    total == null
                      ? '等待 CLI 返回统计'
                      : '原生会话累计输入 ' +
                          x.input +
                          '，输出 ' +
                          x.output +
                          '，总计 ' +
                          total,
                  ),
                  x.cached != null &&
                    x.input > 0 &&
                    item(
                      '缓存命中 ' + pct(x.cached, x.input),
                      '缓存读取 ' + x.cached + ' / 输入 ' + x.input,
                    ),
                  item(
                    x.window ? '上下文 ' + pct(x.used, x.window) : '上下文 —',
                    x.window
                      ? '已用 ' + x.used + ' / ' + x.window
                      : '缺少 CLI 上报的上下文用量或容量',
                  ),
                ),
          ),
      )
    }
    function Speed({ sessionId, model, provider, locked, reportFailure }) {
      const [speed, show] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      async function request(value, signal) {
        const url = new URL('native-agents/models', document.baseURI)
        url.search = new URLSearchParams({
          provider,
          model,
          sessionId,
          speed: value,
        })
        const res = await fetch(url.href, {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'content-type': 'application/json',
            'x-native-agents': 'speed',
          },
          body: '{}',
          signal,
        })
        const data = await res.json()
        if (!res.ok) throw Error(data.error || '速度设置失败')
        show(data.supported ? data.speed : null)
      }
      React.useEffect(() => {
        const ctrl = new AbortController()
        request('read', ctrl.signal).catch(() => {})
        return () => ctrl.abort()
      }, [sessionId, model, provider])
      if (!speed) return null
      return h(
        'label',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '7px 10px',
            gap: 14,
            fontSize: 13,
            color: 'var(--dsw-alias-label-primary)',
          },
        },
        '速度',
        h(
          'select',
          {
            'aria-label': '生成速度',
            disabled: locked || busy,
            value: speed,
            style: {
              font: 'inherit',
              color: 'inherit',
              background: 'transparent',
              border: 0,
            },
            onChange: async (ev) => {
              setBusy(true)
              try {
                await request(ev.target.value, AbortSignal.timeout(5000))
              } catch (err) {
                reportFailure?.(err.message)
              } finally {
                setBusy(false)
              }
            },
          },
          h('option', { value: 'default' }, '跟随 CLI'),
          h('option', { value: 'standard' }, '标准'),
          h('option', { value: 'fast' }, '快速（可能增加用量）'),
        ),
      )
    }
    function Switch({ sessionId, dir, models, locked }) {
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const state = React.useSyncExternalStore(
        (fn) => dir.store.subscribe(fn),
        () => dir.store.getSnapshot(),
      )
      const current = agentOf(state.current?.provider)
      const mounted = React.useRef(false)
      const initialized = React.useRef(false)
      const gemini = React.useRef(null)
      const resync = React.useRef(null)
      React.useLayoutEffect(() => {
        mounted.current = true
        const off = bindPicker(dir, gemini, resync)
        return () => {
          mounted.current = false
          off()
        }
      }, [dir])
      async function choose(next, refreshOnly = false) {
        if (busy) return
        setBusy(next)
        setError('')
        try {
          const before = dir.store.getSnapshot().current
          remember(sessionId, before)
          if (next !== 'dsh') {
            const url = new URL('native-agents/models', document.baseURI)
            url.searchParams.set('provider', next)
            url.searchParams.set('sessionId', sessionId)
            const response = await fetch(url.href, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: '{}',
              signal: AbortSignal.timeout(25000),
            })
            const status = await response.json()
            if (!response.ok || !status.ok)
              throw Error(status.error || '读取模型失败')
            if (next === 'native-agy') gemini.current = status.gemini
            await models.refreshCatalog()
          }
          if (!mounted.current || refreshOnly) return
          const catalog = models.catalogState.getSnapshot().value
          if (!catalog) throw Error('模型目录尚未就绪')
          const now = dir.store.getSnapshot().current
          if (
            before?.provider !== now?.provider ||
            before?.model !== now?.model
          )
            throw Error('模型已更改，请重新选择')
          const target =
            next === 'dsh'
              ? restore(sessionId, catalog)
              : { provider: next, model: 'default' }
          if (
            !catalog.groups.some(
              (g) =>
                g.id === target.provider &&
                g.models.some((m) => m.id === target.model),
            )
          )
            throw Error('未加载对应模型，请重试')
          const result = await dir.select(target)
          if (!result.ok) throw Error(result.error?.message || '切换失败')
        } catch (err) {
          if (mounted.current) setError(err.message)
        } finally {
          if (mounted.current) setBusy('')
        }
      }
      React.useEffect(() => {
        if (state.status !== 'ready' || initialized.current) return
        initialized.current = true
        if (
          ['native-codex', 'native-claude'].includes(current) ||
          (['native-agy', 'native-grok'].includes(current) &&
            state.groups.find((g) => g.id === current)?.models.length === 1)
        )
          choose(current, true)
      }, [current, state.status])
      React.useEffect(() => {
        if (
          current !== 'native-agy' ||
          locked ||
          state.current?.model !== 'default'
        )
          return
        const ctrl = new AbortController()
        const url = new URL('native-agents/models', document.baseURI)
        url.search = new URLSearchParams({
          provider: current,
          sessionId,
          labelOnly: '1',
        })
        fetch(url.href, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal: ctrl.signal,
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (data?.gemini && !ctrl.signal.aborted) {
              gemini.current = data.gemini
              resync.current?.()
            }
          })
          .catch(() => {})
        return () => ctrl.abort()
      }, [current, sessionId, locked, state.current?.model])
      const disabled =
        !!busy ||
        locked ||
        state.status === 'selecting' ||
        state.status === 'loading'
      const style = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        height: 28,
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 13,
        position: 'relative',
        whiteSpace: 'nowrap',
        padding: '0 5px',
        borderRadius: 7,
      }
      const svg = (paths, size) =>
        h(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
          },
          h('path', { d: paths }),
        )
      return h(
        'span',
        { style, title: error || '切换 Agent，右侧选择模型' },
        svg(
          'M12 3v3M5 6h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2ZM8 11v2m8-2v2m-6 3h4',
          16,
        ),
        h(
          'span',
          { 'aria-live': 'polite' },
          busy ? '读取中…' : labels[current],
        ),
        svg('m6 9 6 6 6-6', 12),
        h(
          'select',
          {
            'aria-label': '切换 Agent',
            value: current,
            disabled,
            style: {
              position: 'absolute',
              inset: 0,
              opacity: 0,
              width: '100%',
              height: '100%',
              cursor: disabled ? 'wait' : 'pointer',
            },
            onChange: (e) => {
              const value = e.target.value
              if (value === 'refresh') choose(current, true)
              else choose(value)
            },
            onFocus: (e) =>
              (e.currentTarget.parentNode.style.outline =
                '1px solid var(--dsw-alias-border-l3)'),
            onBlur: (e) => (e.currentTarget.parentNode.style.outline = ''),
          },
          ...Object.entries(labels).map(([id, name]) =>
            h(
              'option',
              { key: id, value: id },
              id === 'dsh' ? 'DSH（默认）' : name,
            ),
          ),
          current !== 'dsh'
            ? h('option', { value: 'refresh' }, '重新读取模型')
            : null,
        ),
        error
          ? h(
              'button',
              {
                type: 'button',
                role: 'alert',
                title: error,
                onClick: () => setError(''),
                style: {
                  position: 'relative',
                  border: 0,
                  background: 'transparent',
                  color: 'var(--dsw-alias-state-error-primary)',
                  maxWidth: 160,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  fontSize: 12,
                },
              },
              error,
            )
          : null,
      )
    }
    return {
      inject: ['slots', 'sessions', 'modelDirectories', 'uiConversation'],
      apply(ctx) {
        ctx.slots.inject('conversation.chat.markdown.fence', () =>
          ctx.slots.register(
            {
              name: 'conversation.chat.markdown.fence',
              key: 'dsh-native-run',
              id: 'native-agents-inline',
              inject: (sessionId) => ({
                sessionId,
                chat: ctx.uiConversation.binding(sessionId).target('chat'),
              }),
            },
            InlineRun,
          ),
        )
        for (const [name, id, order, Component] of [
          ['conversation.composer.dock', 'native-agents-usage', -1, NativeDock],
          [
            'conversation.input.dock',
            'native-agents-progress',
            10,
            PinnedAgents,
          ],
        ])
          ctx.slots.inject(name, () =>
            ctx.slots.register(
              {
                name,
                id,
                order,
                inject: (sessionId) => ({
                  sessionId,
                  store: ctx.modelDirectories.directoryFor(sessionId).store,
                }),
              },
              ({ sessionId, store }) => {
                const provider = React.useSyncExternalStore(
                  (fn) => store.subscribe(fn),
                  () => store.getSnapshot(),
                ).current?.provider
                if (
                  !sessionId ||
                  agentOf(provider) === 'dsh' ||
                  ctx.sessions.subagentAddress(sessionId) !== undefined
                )
                  return null
                return h(Component, {
                  key: sessionId + provider,
                  chat: ctx.uiConversation.binding(sessionId).target('chat'),
                  sessionId,
                  provider,
                })
              },
            ),
          )

        ctx.slots.inject('conversation.input.model.options', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.model.options',
              id: 'native-agents-speed',
              order: 10,
              inject: (sessionId) => ({
                sessionId,
                store: ctx.modelDirectories.directoryFor(sessionId).store,
              }),
            },
            (props) => {
              const store = props.store
              const current = React.useSyncExternalStore(
                (fn) => store.subscribe(fn),
                () => store.getSnapshot(),
              ).current
              if (!['native-codex', 'native-grok'].includes(current?.provider))
                return null
              return h(Speed, {
                ...props,
                provider: current.provider,
                model: current.model,
                key: JSON.stringify([
                  props.sessionId,
                  current.provider,
                  current.model,
                ]),
              })
            },
          ),
        )

        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.left',
              id: 'native-agents-switch',
              order: 15,
              inject: (sessionId) => ({ sessionId }),
            },
            (props) => {
              const id = props.sessionId
              if (!id || ctx.sessions.subagentAddress(id) !== undefined)
                return null
              const models = ctx.modelDirectories
              return h(Switch, {
                key: id,
                sessionId: id,
                dir: models.directoryFor(id),
                models,
                locked: props.locked,
              })
            },
          ),
        )
      },
    }
  },
})
