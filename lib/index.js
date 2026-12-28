// dsh-next-predict —— 输入框预测·宿主半。
//
// 做一件事：客户端在某一轮正常结束后 POST /next-predict/api/suggest，这里读该会话的
// 「模型表面」（只有人话：user/message 与 assistant/message 的文本），拼提示词，
// 用 ctx.llm.stream 做一次不写回会话的补全——这一步就是 Codex 的「临时分支」。
// 结果经 core/filter 清洗后返回；客户端把它显示成输入框灰字，Tab 采纳。
//
// 依赖的 Host 服务：webServer（同源 HTTP 路由）、sessionQuery（读表面）、llm（补全）。
//
// 两处踩过的坑：
// - reasoningEffort：GLM-5.3 只认 low/high/max（不传默认 max），预测用 high；但 dsh 的
//   llm-pi-ai 目录里模型没声明 reasoningEfforts 时会拒收 effort，所以 profile 的
//   llm-pi-ai → glm-5.3-flash 需要补上 low/high/max 声明（见 README 的「模型档位」一节）。
// - 不传 purpose：purpose 非空就走后台通道，且 'compaction' 会被代理 422（mneme 的教训）。

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import {
  POLICY_DEFAULTS,
  buildRequest,
  createDailyCap,
  createTelemetry,
  foldTurns,
  sanitize,
  shouldPredict,
} from '../core/index.js'

/** Cordis 插件名。 */
export const name = 'dsh-next-predict'

/** 需要的宿主服务。 */
export const inject = ['webServer', 'sessionQuery', 'llm']

/** 路由前缀；客户端 fetch 同源路径。 */
const ROUTE = '/next-predict/api'

/** 状态与流水目录：默认 ~/.dsh/next-predict（可用环境变量 NEXT_PREDICT_STATE_DIR 覆盖）。 */
const STATE_DIR = process.env.NEXT_PREDICT_STATE_DIR || join(homedir(), '.dsh', 'next-predict')
const DAILY_PATH = join(STATE_DIR, 'daily.json')
const EVENTS_PATH = join(STATE_DIR, 'events.jsonl')

/** 缺省参数（2026-12-28：按用户要求回到 GLM-5.3-Flash + 思考深度 high；额度不足时留空不降级）。 */
const DEFAULTS = Object.freeze({
  enabled: true,
  provider: 'zai-coding-cn',
  model: 'glm-5.3-flash',
  /** 思考深度：GLM-5.3 只认 low/high/max（不传默认 max）；预测要 high。 */
  reasoningEffort: 'high',
  maxTurns: 6,
  maxChars: 80,
  timeoutMs: POLICY_DEFAULTS.timeoutMs,
  dailyCap: POLICY_DEFAULTS.dailyCap,
})

// ── 设置卡 ────────────────────────────────────────────────────────────────────
// 字段必须 .volatile()：设置页只投影带 volatile 标记的字段；代价是 apply 收到的是
// 活引用（读值要 .get()），写入后不重启即时生效。

const LIVE_CAPABLE = typeof z.boolean().volatile === 'function'
const VOLATILE_REF = Symbol.for('cosmokit.volatile.write')

/** 标记一个字段为即时生效。 */
function live(schema) {
  return LIVE_CAPABLE ? schema.volatile() : schema
}

/** 读一个可能为活引用的字段。 */
function readField(config, key) {
  const value = config?.[key]
  return typeof value === 'object' && value !== null && VOLATILE_REF in value && typeof value.get === 'function'
    ? value.get()
    : value
}

export const Config = z.object({
  enabled: live(z.boolean().default(DEFAULTS.enabled)),
  provider: live(z.string().default(DEFAULTS.provider)),
  model: live(z.string().default(DEFAULTS.model)),
  reasoningEffort: live(z.union(['low', 'high', 'max']).default(DEFAULTS.reasoningEffort)),
  maxTurns: live(z.number().step(1).min(2).max(12).default(DEFAULTS.maxTurns)),
  maxChars: live(z.number().step(1).min(20).max(240).default(DEFAULTS.maxChars)),
  timeoutMs: live(z.number().step(500).min(2000).max(120000).default(DEFAULTS.timeoutMs)),
  dailyCap: live(z.number().step(10).min(0).max(2000).default(DEFAULTS.dailyCap)),
  // 输出上限（含 high 思考的 reasoning token；200 会被思考吃光导致 content 为空）。
  maxTokens: live(z.number().step(1).min(64).max(8192).default(POLICY_DEFAULTS.maxTokens)),
})

// ── 表面 → 轮次 ───────────────────────────────────────────────────────────────

/** 把 content 块数组里的文本拼起来，跳过思考/工具噪音。 */
function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 把模型表面折成中立消息列表。运行时注入的 user 消息（source.kind 非 'user'）不算人话。 */
export function segmentsOfSurface(events) {
  const segments = []
  for (const event of events ?? []) {
    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind
      if (kind !== undefined && kind !== 'user') continue
      const text = textOfBlocks(event.data?.content)
      if (text.trim() !== '') segments.push({ role: 'user', text })
    } else if (event.type === 'assistant/message') {
      const text = textOfBlocks(event.data?.message?.content)
      if (text.trim() !== '') segments.push({ role: 'assistant', text })
    }
  }
  return segments
}

// ── 请求体 / 响应 ─────────────────────────────────────────────────────────────

/** 读 JSON 请求体，封顶 64KB。 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')
      if (raw.trim() === '') return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

function writeJson(res, status, body) {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

// ── 信任围栏 ──────────────────────────────────────────────────────────────────
// 这条路由会花额度，不能让任意网页对着本机端口乱发。跨站请求一律拒绝；
// Host 是回环地址、或在宿主 trustedHosts 里、或与请求自己的 Origin 同源，才放行。

function trustedHostsOf(ctx) {
  const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [])
  const startup = ctx.get('webStartup')
  if (startup !== undefined) return strings(startup.trustedHosts)
  const runtime = ctx.get('webRuntime')
  if (runtime !== undefined) return strings(runtime.trustedHosts)
  return []
}

function hostAuthority(value) {
  // 去掉端口与方括号，只留主机名。
  const host = String(value ?? '').toLowerCase()
  const withoutPort = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0]
  return withoutPort
}

function isLoopback(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

function isTrustedRequest(req, ctx) {
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site === 'cross-site') return false
  const hostHeader = String(req.headers.host ?? '')
  const hostname = hostAuthority(hostHeader)
  if (isLoopback(hostname)) return true
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== 'null') {
    try {
      if (hostAuthority(new URL(origin).host) === hostname) return true
    } catch {
      // Origin 解析不了就当不可信。
    }
  }
  return trustedHostsOf(ctx).some((trusted) => hostAuthority(trusted) === hostname)
}

// ── 入口 ──────────────────────────────────────────────────────────────────────

/**
 * 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx 根作用域上下文。
 * @param {Record<string, unknown>} [config] Loader 行上的 config（活引用）。
 */
export function apply(ctx, config) {
  const log = (message, error) => {
    const line = error === undefined ? message : `${message}: ${error?.stack ?? String(error)}`
    try {
      ctx.logger?.info?.(`[next-predict] ${line}`)
    } catch {
      // 日志失败不影响主流程。
    }
    if (ctx.logger?.info === undefined) console.log(`[next-predict] ${line}`)
  }

  const warn = (message, error) => {
    try {
      ctx.logger?.warn?.(`[next-predict] ${message}`, error === undefined ? '' : error)
    } catch {
      // 忽略。
    }
  }

  const readConfig = () => ({
    enabled: readField(config, 'enabled') ?? DEFAULTS.enabled,
    provider: String(readField(config, 'provider') ?? DEFAULTS.provider),
    model: String(readField(config, 'model') ?? DEFAULTS.model),
    reasoningEffort: String(readField(config, 'reasoningEffort') ?? DEFAULTS.reasoningEffort),
    maxTurns: Number(readField(config, 'maxTurns') ?? DEFAULTS.maxTurns),
    maxChars: Number(readField(config, 'maxChars') ?? DEFAULTS.maxChars),
    timeoutMs: Number(readField(config, 'timeoutMs') ?? DEFAULTS.timeoutMs),
    dailyCap: Number(readField(config, 'dailyCap') ?? DEFAULTS.dailyCap),
    maxTokens: Number(readField(config, 'maxTokens') ?? POLICY_DEFAULTS.maxTokens),
  })

  const telemetry = createTelemetry(EVENTS_PATH, 'dsh')
  const dailyCap = createDailyCap(
    () => {
      try {
        return JSON.parse(readFileSync(DAILY_PATH, 'utf8'))
      } catch {
        return undefined
      }
    },
    (state) => {
      mkdirSync(dirname(DAILY_PATH), { recursive: true })
      writeFileSync(DAILY_PATH, JSON.stringify(state))
    },
    readConfig().dailyCap,
  )

  /** 同一会话同时在飞的预测只留一个。 */
  const inFlight = new Map()

  /** 把目录里的模型别名对一下目录（大小写/别名容错），对不上就原样用。 */
  const resolveModelId = async (provider, model) => {
    try {
      const list = typeof ctx.llm.listModels === 'function' ? await ctx.llm.listModels(provider) : []
      if (!Array.isArray(list) || list.length === 0) return model
      if (list.some((row) => row?.id === model)) return model
      const lower = model.toLowerCase()
      const hit = list.find((row) => typeof row?.id === 'string' && row.id.toLowerCase() === lower)
      return hit?.id ?? model
    } catch {
      return model
    }
  }

  /** 读表面并折成轮次。 */
  const turnsOf = async (sessionId) => {
    const surface = await ctx.sessionQuery.readSurface(sessionId)
    return foldTurns(segmentsOfSurface(surface?.events))
  }

  /** 一次预测。 */
  const predict = async (sessionId) => {
    const cfg = readConfig()
    const started = Date.now()
    let turns
    try {
      turns = await turnsOf(sessionId)
    } catch (error) {
      telemetry.log('error', { sessionId, stage: 'surface', error: String(error) })
      return { text: null, reason: 'surface_failed' }
    }

    const verdict = shouldPredict({ enabled: cfg.enabled, reasonKind: 'completed', turnCount: turns.length })
    if (!verdict.ok) {
      telemetry.log('skipped', { sessionId, reason: verdict.reason })
      return { text: null, reason: verdict.reason }
    }

    const grant = dailyCap.tryAcquire()
    if (!grant.granted) {
      telemetry.log('suppressed', { sessionId, reason: 'daily_cap', count: grant.count })
      return { text: null, reason: 'daily_cap' }
    }

    const request = buildRequest(turns, { maxTurns: cfg.maxTurns, maxChars: cfg.maxChars })
    let raw
    try {
      const chunks = ctx.llm.stream({
        provider: cfg.provider,
        model: await resolveModelId(cfg.provider, cfg.model),
        messages: [
          {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: request.user }],
            source: { kind: 'plugin', plugin: name },
          },
        ],
        system: request.system,
        maxTokens: cfg.maxTokens || POLICY_DEFAULTS.maxTokens,
        reasoningEffort: cfg.reasoningEffort || undefined,
        signal: AbortSignal.timeout(cfg.timeoutMs),
      })
      const parts = []
      let failed = false
      for await (const chunk of chunks) {
        if (chunk.type === 'text-delta') parts.push(chunk.text)
        else if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) failed = true
      }
      raw = parts.join('')
      if (failed && raw.trim() === '') throw new Error('stream failed')
    } catch (error) {
      warn('预测请求失败', error)
      telemetry.log('error', { sessionId, stage: 'model', error: String(error), ms: Date.now() - started })
      return { text: null, reason: 'model_failed' }
    }

    const result = sanitize(raw, { turns, maxChars: cfg.maxChars })
    const ms = Date.now() - started
    telemetry.log(result.text === null ? 'suppressed' : 'predict', {
      sessionId,
      reason: result.reason,
      text: result.text,
      parsedAs: result.parsedAs,
      ms,
      turns: turns.length,
      promptChars: request.user.length,
      model: `${cfg.provider}/${cfg.model}`,
    })
    return { text: result.text, reason: result.reason, ms }
  }

  /** 同一会话复用在飞的 Promise。 */
  const suggest = (sessionId) => {
    const existing = inFlight.get(sessionId)
    if (existing !== undefined) return existing
    const pending = predict(sessionId).finally(() => inFlight.delete(sessionId))
    inFlight.set(sessionId, pending)
    return pending
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler: async (req, res) => {
          try {
            if (!isTrustedRequest(req, ctx)) {
              writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
              return
            }
            if (req.method !== 'POST') {
              writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
              return
            }
            const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
            const method = pathname.startsWith(`${ROUTE}/`) ? pathname.slice(ROUTE.length + 1) : ''
            if (method.includes('/')) {
              writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'unknown method' } })
              return
            }
            const body = await readJsonBody(req)
            const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''

            if (method === 'suggest') {
              if (sessionId === '') {
                writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId required' } })
                return
              }
              const value = await suggest(sessionId)
              writeJson(res, 200, { ok: true, value })
              return
            }
            if (method === 'accepted') {
              telemetry.log('accepted', { sessionId, text: typeof body.text === 'string' ? body.text : undefined })
              writeJson(res, 200, { ok: true, value: null })
              return
            }
            if (method === 'status') {
              const cfg = readConfig()
              let last = null
              try {
                const lines = readFileSync(EVENTS_PATH, 'utf8').trim().split('\n')
                last = JSON.parse(lines[lines.length - 1])
              } catch {
                last = null
              }
              writeJson(res, 200, {
                ok: true,
                value: {
                  enabled: cfg.enabled,
                  used: dailyCap.used(),
                  cap: cfg.dailyCap,
                  provider: cfg.provider,
                  model: cfg.model,
                  reasoningEffort: cfg.reasoningEffort,
                  last,
                },
              })
              return
            }
            writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `unknown method "${method}"` } })
          } catch (error) {
            warn('路由处理失败', error)
            writeJson(res, 500, { ok: false, error: { code: 'internal', message: String(error?.message ?? error) } })
          }
        },
      }),
    'dsh-next-predict: /next-predict/api routes',
  )

  log('已挂载 /next-predict/api')
}
