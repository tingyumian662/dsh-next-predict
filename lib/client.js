window.__ModuleLoader__.load({ id: "dsh-next-predict", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
// dsh-next-predict —— 输入框预测·客户端半（源码）。
//
// build-client.mjs 会把本文件原样包进宿主的模块加载器：
//   window.__ModuleLoader__.load({ id, factory: (require) => { var module = {exports:{}}; ... } })
// 所以这里用 CommonJS 形态拿 react（宿主供给），不 import 任何 @deepseek-ai/*（客户端纯净性门禁）。
//
// 做四件事：
// 1. 跟着前台会话走（sessions.list 里被主视图 retain 的那一行），用 remote.session.follow 订阅它的事件流；
// 2. 收到正常结束的 turn/end → 延迟一下 → POST /next-predict/api/suggest，结果存进本地 store；
// 3. 接管官方插槽 conversation.input.placeholder（空输入框里的占位符）：有建议显示灰字，没有就原样
//    渲染内置提示。之所以「始终接管」而不是只在有建议时接管：插槽的选择器只在 composer 重渲染时
//    才被求值，而建议是异步到的——组件常驻后用 useSyncExternalStore 订阅 store，才能在建议到达时
//    立刻刷新，不依赖任何重渲染时机；
// 4. document 捕获阶段监听 Tab/Esc：编辑器为空且有建议时 Tab 把建议写成草稿（不发送），Esc 忽略。
//    编辑器为空时 slash 补全菜单不可能开着，所以 Tab 不会和它抢。

// 壳里是 CommonJS 形态：本文件只能用 exports.xxx / require，不能用 ESM 语法。
const React = require('react')

const { createElement, useCallback, useEffect, useRef, useState, useSyncExternalStore } = React

const ROUTE = '/next-predict/api'
const SLOT = 'conversation.input.placeholder'
/** 建议有效期：过了就不再显示。 */
const TTL_MS = 10 * 60 * 1000
/** 回合结束到发起预测的延迟：给界面一点收尾时间，也让连点“停止/继续”的用户不打额度。 */
const DELAY_MS = 300

/** 服务依赖：remote 与 remote.session 各是一个 cordis 服务，要同时 inject 才能碰 ctx.remote.session。 */
exports.inject = ['sessions', 'remote', 'remote.session']

// ── store ─────────────────────────────────────────────────────────────────────

/** 每个会话至多一条建议；version 供 useSyncExternalStore 感知变化。 */
function createStore() {
  const bySession = new Map()
  const listeners = new Set()
  let version = 0
  const emit = () => {
    version += 1
    for (const listener of listeners) listener()
  }
  return {
    set(sessionId, entry) {
      bySession.set(sessionId, entry)
      emit()
    },
    clear(sessionId) {
      if (bySession.delete(sessionId)) emit()
    },
    get(sessionId) {
      return bySession.get(sessionId)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getVersion() {
      return version
    },
  }
}

/** 主视图正在显示的会话：被 mainView retain 的那一行（多行并存时取 updatedAt 最新的）。 */
function resolveCurrentSessionId(list) {
  if (list === undefined) return undefined
  const rows = list.byId ?? {}
  let best
  for (const [key, row] of Object.entries(rows)) {
    if ((row?.retainedBy?.mainView ?? 0) <= 0) continue
    const id = row.id === undefined || row.id === '' ? key : row.id
    const updatedAt = row.updatedAt ?? Number.NEGATIVE_INFINITY
    if (best === undefined || updatedAt > best.updatedAt) best = { id, updatedAt }
  }
  return best?.id
}

async function postJson(path, body) {
  const response = await fetch(`${ROUTE}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const payload = await response.json()
  if (!payload?.ok) throw new Error(payload?.error?.message ?? 'request failed')
  return payload.value
}

// ── 占位符组件 ────────────────────────────────────────────────────────────────

/** 从同一座 composer 里读编辑器的 data-placeholder（内置提示文案）。 */
function readBuiltInHint(node) {
  if (!node || typeof document === 'undefined') return ''
  const scope = node.parentElement?.parentElement ?? node.parentElement ?? document
  const editor = scope.querySelector('[data-placeholder]')
  return editor?.getAttribute('data-placeholder') ?? ''
}

/** 有建议：灰字；没有：内置提示原样渲染。 */
function Placeholder({ matched, store }) {
  useSyncExternalStore(store.subscribe, store.getVersion)
  const ref = useRef(null)
  const entry = matched?.sessionId === undefined ? undefined : store.get(matched.sessionId)
  const fresh = entry !== undefined && Date.now() - entry.ts <= TTL_MS
  const [hint, setHint] = useState('')

  useEffect(() => {
    setHint(readBuiltInHint(ref.current))
  })

  if (fresh && entry.status === 'ready' && typeof entry.text === 'string' && entry.text !== '') {
    return createElement('span', {
      ref,
      'data-next-predict': 'ghost',
      title: 'Tab 采纳（可编辑，不发送） · Esc 忽略',
      style: { opacity: '0.7', cursor: 'default' },
    }, entry.text)
  }
  return hint === '' ? null : createElement('span', { ref, 'data-next-predict': 'hint' }, hint)
}

// ── 入口 ──────────────────────────────────────────────────────────────────────

// ── 设置卡 ────────────────────────────────────────────────────────────────────
// dsh 不会从宿主 Config schema 自动生成设置页：插件卡片要插件客户端自己往
// `plugins.bundle.config` slot 注册 React 组件（key = 包的包名；官方文档
// configuration-pages：它是 keyed slot，页面用 {entryKey: pkg.name} 取）。
// 之前注册到 `plugins.item` 是错的——那只是往「内置」列表挂一条。
// 卡片写的是本插件在 profile 里的配置（命名空间 = 插件行 id `next-predict`）。

const SETTINGS_NS = 'next-predict'
/** 必须等于 package.json 的 name（页面用 {entryKey: pkg.name} 取本条目）。 */
const BUNDLE_NAME = 'dsh-next-predict'
const STATUS_PATH = '/next-predict/api/status'
const CARD_STYLE_ID = 'dsh-next-predict-card-style'

/** 与 lib/index.js 的 DEFAULTS 保持一致（schema 没写过的字段显示这些）。 */
const CARD_DEFAULTS = {
  enabled: true,
  provider: 'zai-coding-cn',
  model: 'glm-5.3-flash',
  reasoningEffort: 'high',
  maxTurns: 6,
  maxChars: 80,
  timeoutMs: 60000,
  dailyCap: 300,
  maxTokens: 4096,
}

const CARD_CSS = [
  '.znp-card{list-style:none;border:.5px solid var(--dsw-alias-border-l4,rgba(127,127,127,.28));',
  'border-radius:16px;background:var(--dsw-alias-bg-layer-3,transparent);font-family:inherit}',
  '.znp-card[data-open="1"]{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.07));',
  'border-color:var(--dsw-alias-label-dimmed,rgba(127,127,127,.5))}',
  '.znp-head{width:100%;appearance:none;border:0;background:none;font:inherit;color:inherit;',
  'text-align:left;cursor:pointer;display:flex;align-items:center;gap:12px;padding:14px 16px;border-radius:12px}',
  '.znp-headtext{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}',
  '.znp-name{font-size:15px;font-weight:600;line-height:1.4}',
  '.znp-desc{font-size:13px;line-height:1.5;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.9))}',
  '.znp-chev{flex:none;width:7px;height:7px;margin-right:3px;',
  'border-right:1.5px solid var(--dsw-alias-label-tertiary,rgba(127,127,127,.9));',
  'border-bottom:1.5px solid var(--dsw-alias-label-tertiary,rgba(127,127,127,.9));',
  'transform:rotate(45deg);transition:transform .16s}',
  '.znp-card[data-open="1"] .znp-chev{transform:rotate(225deg)}',
  '.znp-body{border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));',
  'margin:0 16px;padding:14px 0 10px}',
  '.znp-sec{margin:0 0 16px}',
  '.znp-h{font-size:13px;font-weight:600;line-height:1.5;margin:0 0 3px}',
  '.znp-p{margin:0 0 8px;font-size:12px;line-height:1.5;',
  'color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.9))}',
  '.znp-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
  '.znp-switch{display:inline-flex;align-items:center;gap:9px;cursor:pointer}',
  '.znp-opt{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.34));background:none;',
  'color:inherit;border-radius:8px;padding:5px 12px;font:inherit;font-size:12.5px;cursor:pointer}',
  '.znp-opt[data-on="1"]{border-color:var(--dsw-alias-brand-primary,#07974b);',
  'color:var(--dsw-alias-brand-primary,#07974b);font-weight:600;background:rgba(7,193,96,.1)}',
  '.znp-opt:disabled{opacity:.45;cursor:default}',
  '.znp-input{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.34));background:transparent;',
  'color:inherit;border-radius:8px;padding:4px 8px;font:inherit;font-size:12.5px;min-width:0}',
  '.znp-num{width:84px}',
  '.znp-msg{margin-top:8px;font-size:11.5px;line-height:1.5;',
  'color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.8))}',
  '.znp-msg.err{color:var(--dsw-alias-label-error,#d24a43)}',
  '.znp-pre{white-space:pre-wrap;word-break:break-word;font-size:11.5px;line-height:1.6;',
  'background:rgba(127,127,127,.12);border-radius:8px;padding:8px 10px;margin:6px 0 0}',
].join('')

function ensureCardStyle() {
  if (typeof document === 'undefined' || document.getElementById(CARD_STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = CARD_STYLE_ID
  style.textContent = CARD_CSS
  document.head.appendChild(style)
}

/** 从注入的 owner 上取服务：get 优先，属性兜底（和 boot-animation 的 serviceAt 同款）。 */
function serviceAt(owner, name) {
  try {
    if (owner !== null && owner !== undefined && typeof owner.get === 'function') {
      const value = owner.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch {
    // 未提供该服务。
  }
  try {
    return owner === null || owner === undefined ? undefined : owner[name]
  } catch {
    return undefined
  }
}

/** 页面给的 form（或注入的 configForms scope）的读写面：{source, fallback, mutate, remoteMutate}。 */
function cardForm(props) {
  const pageForm = props.form
  const scope = props.scope
  const observable = pageForm !== undefined && pageForm !== null
    && typeof pageForm.subscribe === 'function' && typeof pageForm.getSnapshot === 'function'
  const observableScope = scope !== undefined && scope !== null
    && typeof scope.subscribe === 'function' && typeof scope.getSnapshot === 'function'
  const source = observable ? pageForm : (observableScope ? scope : null)
  let fallback = {}
  if (pageForm !== undefined && pageForm !== null && pageForm.state !== undefined) fallback = pageForm.state
  else if (scope !== undefined && scope !== null && typeof scope.getSnapshot === 'function') fallback = scope.getSnapshot()
  const mutate = (() => {
    if (pageForm !== undefined && pageForm !== null && typeof pageForm.mutate === 'function') {
      return (ops, revision) => pageForm.mutate(ops, revision)
    }
    if (scope !== undefined && scope !== null && typeof scope.mutate === 'function') {
      return (ops, revision) => scope.mutate(ops, revision)
    }
    return null
  })()
  const remoteMutate = (() => {
    const remote = props.remote
    const settings = remote !== undefined && remote !== null ? remote.settings : undefined
    if (settings !== undefined && settings !== null && typeof settings.mutate === 'function') {
      return (namespace, ops, revision) => settings.mutate(namespace, ops, revision)
    }
    return null
  })()
  return { source, fallback, mutate, remoteMutate }
}

/** 页面求和行用的摘要（纯字符串，无 hook）。 */
function NextPredictSummary() {
  return '模型、思考深度、开关与每日上限'
}

/** 入口：按页面要的形态挑一个（summary / page）——不能有 hook，否则两个形态的 hook 数不一致。 */
function NextPredictSettingsEntry(props) {
  return props.view === 'summary'
    ? NextPredictSummary()
    : createElement(NextPredictSettings, props)
}

function NextPredictSettings(props) {
  const [open, setOpen] = useState(false)
  const [failure, setFailure] = useState(null)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState({})
  const [status, setStatus] = useState(null)

  ensureCardStyle()

  const form = cardForm(props)
  const source = form.source
  const subscribe = useCallback(
    (listener) => (source === null ? function () {} : source.subscribe(listener)),
    [source],
  )
  const readSnapshot = useCallback(
    () => (source === null ? form.fallback : source.getSnapshot()),
    [source, form.fallback],
  )
  const snapshot = useSyncExternalStore(subscribe, readSnapshot)
  const stored = (snapshot && snapshot.value) || {}

  const shown = (field) => (draft[field] !== undefined ? draft[field] : (stored[field] !== undefined ? stored[field] : CARD_DEFAULTS[field]))
  const enabled = shown('enabled') !== false
  const provider = String(shown('provider'))
  const model = String(shown('model'))
  const effort = String(shown('reasoningEffort'))
  const maxTurns = String(shown('maxTurns'))
  const maxChars = String(shown('maxChars'))
  const timeoutMs = String(shown('timeoutMs'))
  const dailyCap = String(shown('dailyCap'))
  const maxTokens = String(shown('maxTokens'))

  const write = (field, value) => {
    if (form.mutate === null) {
      setFailure('这一页没有连上设置文档，改动不会保存。')
      return
    }
    setBusy(true)
    setFailure(null)
    const revision = snapshot === undefined || snapshot === null ? undefined : snapshot.revision
    const ops = [{ op: 'set', path: [field], value }]
    Promise.resolve(form.mutate(ops, revision))
      .then(async (accepted) => {
        if (accepted !== false) {
          setDraft((current) => {
            if (current[field] === undefined) return current
            const next = { ...current }
            delete next[field]
            return next
          })
          return
        }
        if (form.remoteMutate === null) {
          setFailure('保存失败：本部署没有接受这次修改。')
          return
        }
        try {
          const answer = await form.remoteMutate(SETTINGS_NS, ops, undefined)
          if (answer !== null && typeof answer === 'object' && answer.ok === false) {
            const reason = answer.error === undefined || answer.error === null ? '未说明原因' : String(answer.error.message ?? answer.error)
            setFailure('保存失败：' + reason)
          } else {
            setFailure('保存失败：本部署没有接受这次修改。')
          }
        } catch (error) {
          setFailure('保存失败：' + String(error))
        }
      })
      .catch((error) => setFailure('保存失败：' + String(error)))
      .then(() => setBusy(false))
  }

  const refreshStatus = () => {
    setStatus(null)
    fetch(STATUS_PATH + '?t=' + Date.now(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
      .then((response) => response.json())
      .then((payload) => setStatus(payload && payload.ok ? payload.value : { error: (payload && payload.error && payload.error.message) || '未知错误' }))
      .catch((error) => setStatus({ error: String(error) }))
  }

  useEffect(() => {
    if (open && status === null) refreshStatus()
  }, [open, status])

  const commitNumber = (field, raw) => {
    const value = Number(raw)
    if (!Number.isFinite(value)) {
      setFailure(field + ' 需要是数字')
      return
    }
    write(field, Math.round(value))
  }

  const commitText = (field, raw) => {
    const value = String(raw).trim()
    if (value === '') {
      setFailure(field + ' 不能为空')
      return
    }
    write(field, value)
  }

  const numberField = (field, label, value, hint) => createElement('div', { className: 'znp-sec', key: field },
    createElement('div', { className: 'znp-h' }, label),
    createElement('input', {
      className: 'znp-input znp-num',
      type: 'number',
      value,
      disabled: busy,
      onChange: (event) => setDraft((current) => ({ ...current, [field]: event.target.value })),
      onBlur: (event) => { if (draft[field] !== undefined) commitNumber(field, event.target.value) },
      onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
    }),
    hint === undefined ? null : createElement('div', { className: 'znp-p', style: { marginTop: '6px', marginBottom: '0' } }, hint))

  const header = createElement('button', {
    type: 'button',
    className: 'znp-head',
    'aria-expanded': open,
    onClick: () => setOpen(!open),
  },
  createElement('span', { className: 'znp-headtext' },
    createElement('span', { className: 'znp-name' }, '输入框预测'),
    createElement('span', { className: 'znp-desc' }, '模型、思考深度、开关与每日上限')),
  createElement('span', { className: 'znp-chev' }))

  try {
    if (!open) {
      return createElement('div', { className: 'znp-card', 'data-open': '0' }, header)
    }
    const sections = []

    sections.push(createElement('div', { className: 'znp-sec', key: 'enabled' },
      createElement('label', { className: 'znp-switch' },
        createElement('input', {
          type: 'checkbox',
          checked: enabled,
          disabled: busy,
          onChange: (event) => write('enabled', event.target.checked),
        }),
        createElement('span', { className: 'znp-h', style: { margin: 0 } }, '开启输入框预测')),
      createElement('div', { className: 'znp-p', style: { marginTop: '6px', marginBottom: 0 } },
        enabled ? '每轮回复正常结束后预测下一句，灰字出现在空输入框' : '已关闭：不再请求预测，也不显示灰字')))

    sections.push(createElement('div', { className: 'znp-sec', key: 'model' },
      createElement('div', { className: 'znp-h' }, '模型（provider / model）'),
      createElement('div', { className: 'znp-row' },
        createElement('input', {
          className: 'znp-input',
          style: { width: '150px' },
          type: 'text',
          value: provider,
          disabled: busy,
          'aria-label': 'provider',
          onChange: (event) => setDraft((current) => ({ ...current, provider: event.target.value })),
          onBlur: (event) => { if (draft.provider !== undefined) commitText('provider', event.target.value) },
          onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
        }),
        createElement('input', {
          className: 'znp-input',
          style: { width: '190px' },
          type: 'text',
          value: model,
          disabled: busy,
          'aria-label': 'model',
          onChange: (event) => setDraft((current) => ({ ...current, model: event.target.value })),
          onBlur: (event) => { if (draft.model !== undefined) commitText('model', event.target.value) },
          onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
        })),
      createElement('div', { className: 'znp-p', style: { marginTop: '6px', marginBottom: 0 } },
        '默认 zai-coding-cn / glm-5.3-flash；走 dsh 账号路由可填 deepseek-account / deepseek-flash。改完失焦即保存。')))

    sections.push(createElement('div', { className: 'znp-sec', key: 'effort' },
      createElement('div', { className: 'znp-h' }, '思考深度'),
      createElement('div', { className: 'znp-row' },
        [['low', '低'], ['high', '高'], ['max', '最高']].map((pair) => createElement('button', {
          key: pair[0],
          type: 'button',
          className: 'znp-opt',
          'data-on': pair[0] === effort ? '1' : '0',
          disabled: busy,
          onClick: () => write('reasoningEffort', pair[0]),
        }, pair[1] + '（' + pair[0] + '）'))),
      createElement('div', { className: 'znp-p', style: { marginTop: '8px', marginBottom: 0 } },
        'GLM-5.3 只认 low/high/max（不传默认 max）；预测建议用 high。')))

    sections.push(numberField('dailyCap', '每日上限（次）', dailyCap, '超过后当天不再请求预测，灰字留空'))
    sections.push(numberField('maxTurns', '上下文轮数', maxTurns, '送给模型最近几轮对话'))
    sections.push(numberField('maxChars', '建议字数上限', maxChars, '超过这个长度的候选会被丢掉'))
    sections.push(numberField('timeoutMs', '请求超时（毫秒）', timeoutMs, '超时按失败处理，灰字留空'))
    sections.push(numberField('maxTokens', '输出 token 上限', maxTokens, '含思考的 reasoning token；high 思考时要留够（默认 4096）'))

    let statusNode
    if (status === null) {
      statusNode = createElement('div', { className: 'znp-pre' }, '正在读取…')
    } else if (status.error) {
      statusNode = createElement('div', { className: 'znp-pre' }, '读取失败：' + status.error)
    } else {
      const lines = []
      lines.push('今日已用：' + status.used + ' / ' + status.cap)
      lines.push('当前模型：' + status.provider + ' / ' + status.model + ' · 思考 ' + status.reasoningEffort)
      const last = status.last
      if (last === undefined || last === null) lines.push('最近一次：暂无记录')
      else if (last.kind === 'predict') lines.push('最近一次：预测成功 · ' + (last.ms === undefined ? '-' : last.ms + 'ms') + ' · 「' + String(last.text === null || last.text === undefined ? '' : last.text) + '」')
      else if (last.kind === 'suppressed') lines.push('最近一次：被过滤（' + String(last.reason) + '）· ' + String(last.ms === undefined ? '' : last.ms + 'ms'))
      else if (last.kind === 'error') lines.push('最近一次：出错 · ' + String(last.error === undefined ? '' : last.error).slice(0, 120))
      else lines.push('最近一次：' + String(last.kind) + (last.reason ? '（' + String(last.reason) + '）' : ''))
      statusNode = createElement('div', { className: 'znp-pre' }, lines.join('\n'))
    }
    sections.push(createElement('div', { className: 'znp-sec', key: 'status' },
      createElement('div', { className: 'znp-h' }, '调试 / 状态'),
      createElement('div', { className: 'znp-row' },
        createElement('button', { type: 'button', className: 'znp-opt', disabled: busy, onClick: refreshStatus }, '刷新状态')),
      statusNode))

    if (failure !== null) sections.push(createElement('div', { className: 'znp-msg err', key: 'failure' }, failure))
    if (snapshot && snapshot.status === 'unavailable') {
      sections.push(createElement('div', { className: 'znp-msg', key: 'unavailable' }, '这一页连不上设置文档，改动不会保存。'))
    }

    return createElement('div', { className: 'znp-card', 'data-open': '1' }, header,
      createElement('div', { className: 'znp-body' }, sections))
  } catch (error) {
    return createElement('div', { className: 'znp-card', 'data-open': '1' }, header,
      createElement('div', { className: 'znp-body' }, '输入框预测设置面板渲染失败：' + String(error && error.message ? error.message : error)))
  }
}

/** 把设置卡注册到插件设置页（等 slots/locale/configForms 就绪 + 宿主确实在服务这个命名空间）。 */
function registerSettingsCard(ctx) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['slots', 'configForms'], (owner) => {
    try {
      const slots = serviceAt(owner, 'slots')
      const forms = serviceAt(owner, 'configForms')
      if (slots === undefined || slots === null || typeof slots.inject !== 'function') return
      if (forms === undefined || forms === null || typeof forms.get !== 'function' || typeof forms.whileServed !== 'function') return
      let registration = null
      const contribute = () => {
        if (registration !== null) return
        try {
          registration = slots.inject('plugins.bundle.config', () => slots.register(
            {
              name: 'plugins.bundle.config',
              // keyed slot：页面对这个 bundle 的「设置」tab 用 pkg.name 作为 entryKey 取我们这条。
              key: BUNDLE_NAME,
              inject: () => ({ runtime: React, scope: forms.get(SETTINGS_NS) }),
            },
            NextPredictSettingsEntry,
          ))
        } catch (error) {
          registration = null
          console.warn('[dsh-next-predict] settings card not registered', error)
        }
      }
      const withdraw = () => {
        if (registration === null) return
        const dispose = registration
        registration = null
        try {
          if (typeof dispose === 'function') dispose()
        } catch (error) {
          console.warn('[dsh-next-predict] settings card not withdrawn', error)
        }
      }
      const serve = () => forms.whileServed([SETTINGS_NS], () => {
        contribute()
        return withdraw
      })
      if (typeof owner.effect === 'function') owner.effect(serve, 'dsh-next-predict: settings page')
      else serve()
    } catch (error) {
      console.warn('[dsh-next-predict] settings card wiring failed', error)
    }
  })
}

/**
 * 客户端插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx 客户端作用域上下文。
 */
exports.apply = function apply(ctx) {
  // 无条件先打一行：没有这行就分不清「插件没跑」和「跑了但什么都没注册」。
  console.info('[dsh-next-predict] applied')

  const store = createStore()
  /** 会话 → 代次：任何让对话前进的事件都会让在飞的预测作废。 */
  const generations = new Map()
  const bump = (sessionId) => {
    const next = (generations.get(sessionId) ?? 0) + 1
    generations.set(sessionId, next)
    return next
  }
  let currentSessionId
  let stopFollow
  const pendingTimers = new Set()

  const requestSuggestion = (sessionId) => {
    const gen = generations.get(sessionId) ?? 0
    const timer = setTimeout(async () => {
      pendingTimers.delete(timer)
      try {
        const value = await postJson('suggest', { sessionId })
        if ((generations.get(sessionId) ?? 0) !== gen) return // 迟到：对话已前进
        if (typeof value?.text !== 'string' || value.text === '') return // 模型弃权或被过滤
        store.set(sessionId, { status: 'ready', text: value.text, ts: Date.now() })
      } catch (error) {
        console.warn('[dsh-next-predict] suggest failed:', error)
      }
    }, DELAY_MS)
    pendingTimers.add(timer)
  }

  const onSessionEvent = (sessionId, event) => {
    if (event.type === 'user/message') {
      // 任何新的用户消息（含定时任务/插件注入）都说明对话前进了。
      bump(sessionId)
      store.clear(sessionId)
      return
    }
    if (event.type !== 'turn/end') return
    const reason = event.data?.reason?.kind
    if (reason !== undefined && reason !== 'completed') {
      // 中断/出错/额度用尽的回合：不预测，也不留旧建议。
      bump(sessionId)
      store.clear(sessionId)
      return
    }
    requestSuggestion(sessionId)
  }

  const follow = (sessionId) => {
    const controller = new AbortController()
    let disposed = false
    void (async () => {
      try {
        const frames = ctx.remote.session.follow(
          { address: { kind: 'session', sessionId }, maxMessages: 24 },
          controller.signal,
        )
        for await (const frame of frames) {
          if (disposed) return
          if (frame.type === 'event') onSessionEvent(sessionId, frame.event)
        }
      } catch {
        // 掉线的 follow 不重试：下一次切会话会重开。
      }
    })()
    return () => {
      disposed = true
      controller.abort()
    }
  }

  const syncForeground = () => {
    const next = resolveCurrentSessionId(ctx.sessions.list.getSnapshot())
    if (next === currentSessionId) return
    stopFollow?.()
    currentSessionId = next
    stopFollow = next === undefined ? undefined : follow(next)
  }

  syncForeground()
  const unsubscribeList = ctx.sessions.list.subscribe(() => {
    syncForeground()
  })

  // ── 采纳 / 忽略 ─────────────────────────────────────────────────────────────

  const accept = (sessionId, text) => {
    let written = false
    try {
      const actx = ctx.sessions.scope(sessionId)
      const conversation = ctx.get('conversation')
      const input = actx === undefined ? undefined : conversation?.input?.for(actx)
      if (input !== undefined && typeof input.setDraft === 'function') {
        input.setDraft(text)
        if (typeof input.focus === 'function') input.focus()
        written = true
      }
    } catch (error) {
      console.warn('[dsh-next-predict] setDraft failed:', error)
    }
    if (!written) {
      // 兜底：直接往聚焦的编辑器里插（Lexical 走 input 事件同步）。
      const active = document.activeElement
      if (active && active.isContentEditable) document.execCommand('insertText', false, text)
    }
    store.clear(sessionId)
    void postJson('accepted', { sessionId, text }).catch(() => {})
  }

  const isComposer = (node) =>
    node instanceof HTMLElement && node.isContentEditable &&
    (node.hasAttribute('data-composer-input') || node.hasAttribute('data-lexical-editor'))

  const onKeyDown = (event) => {
    if (event.key !== 'Tab' && event.key !== 'Escape') return
    const sessionId = currentSessionId
    const entry = sessionId === undefined ? undefined : store.get(sessionId)
    if (entry === undefined || entry.status !== 'ready') return
    if (Date.now() - entry.ts > TTL_MS) return
    if (!isComposer(document.activeElement)) return
    if (event.key === 'Escape') {
      if (!event.defaultPrevented) {
        event.preventDefault()
        event.stopPropagation()
      }
      store.clear(sessionId)
      return
    }
    // Tab：只在编辑器为空时采纳；用户已经在打字就不抢。
    if (document.activeElement.textContent.trim() !== '') return
    event.preventDefault()
    event.stopPropagation()
    accept(sessionId, entry.text)
  }
  document.addEventListener('keydown', onKeyDown, true)

  // 用户开始打字：建议让位。
  const onInput = () => {
    const sessionId = currentSessionId
    if (sessionId !== undefined && isComposer(document.activeElement)) store.clear(sessionId)
  }
  document.addEventListener('beforeinput', onInput, true)

  // ── 占位符插槽 ─────────────────────────────────────────────────────────────
  // slots 由渲染层发布，用 ctx.get 探测（inject 一个可能缺席的服务会让整个 web boot 停摆）；
  // 等不到就监听 internal/service 再试。
  ctx.effect(() => {
    let installed = false
    const install = () => {
      if (installed) return
      const slots = ctx.get('slots')
      if (slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
      installed = true
      ctx.effect(
        () =>
          slots.inject(SLOT, () =>
            slots.register(
              {
                name: SLOT,
                // 纯路由：编辑器为空的会话都接管，组件内部自己决定显示建议还是内置提示。
                select: (owner) => (owner?.sessionId === undefined ? null : { sessionId: owner.sessionId }),
              },
              (props) => createElement(Placeholder, { matched: props.matched, store }),
            )),
        'dsh-next-predict: placeholder slot',
      )
    }
    const off = ctx.on('internal/service', install)
    install()
    return off
  }, 'dsh-next-predict: placeholder slot watch')

  // 设置卡（插件页「设置」tab 不再是空的）
  registerSettingsCard(ctx)

  ctx.effect(
    () => () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('beforeinput', onInput, true)
      unsubscribeList?.()
      stopFollow?.()
      for (const timer of pendingTimers) clearTimeout(timer)
      pendingTimers.clear()
    },
    'dsh-next-predict: cleanup',
  )
}

return module.exports; } });
