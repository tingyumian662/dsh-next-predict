// 预测门槛与状态：只预测正常结束的回合、迟到结果丢弃、每日上限、TTL。
// 全部是纯逻辑，存储由宿主注入，方便单测。

/** 本地日期键（按宿主给的 now）。 */
export function dayKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 回合结束时要不要预测。
 * @param {{enabled: boolean, reasonKind?: string, stopHookActive?: boolean, turnCount: number, minTurns?: number}} input
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function shouldPredict(input) {
  if (!input.enabled) return { ok: false, reason: 'disabled' }
  // 续跑（stop_hook_active）不是回合结束。
  if (input.stopHookActive) return { ok: false, reason: 'continuation' }
  if (input.reasonKind !== undefined && input.reasonKind !== 'completed') return { ok: false, reason: 'not_completed' }
  if (input.turnCount < (input.minTurns ?? 1)) return { ok: false, reason: 'no_context' }
  return { ok: true }
}

/**
 * 每日上限：宿主注入读写（read() → {date, count}，write(state)）。
 * 跨天自动清零；tryAcquire 在上限内才返回 true。
 */
export function createDailyCap(read, write, cap = 300, now = () => new Date()) {
  return {
    /** @returns {{granted: boolean, count: number}} */
    tryAcquire() {
      const today = dayKey(now())
      const state = read() ?? { date: today, count: 0 }
      const count = state.date === today ? state.count : 0
      if (count >= cap) return { granted: false, count }
      write({ date: today, count: count + 1 })
      return { granted: true, count: count + 1 }
    },
    used() {
      const today = dayKey(now())
      const state = read()
      return state && state.date === today ? state.count : 0
    },
  }
}

/**
 * 回合代次闸：每个会话一个单调递增的代次。预测发出时记下代次，
 * 结果回来时代次已变（用户已经开始下一轮）就作废。
 */
export function createGenerationGate() {
  const current = new Map()
  return {
    bump(sessionId) {
      const next = (current.get(sessionId) ?? 0) + 1
      current.set(sessionId, next)
      return next
    },
    take(sessionId) {
      return current.get(sessionId) ?? 0
    },
    isCurrent(sessionId, ticket) {
      return (current.get(sessionId) ?? 0) === ticket
    },
    clear(sessionId) {
      current.delete(sessionId)
    },
  }
}

/** 建议是否还在有效期内。 */
export function isFresh(timestamp, ttlMs, now = Date.now()) {
  return typeof timestamp === 'number' && now - timestamp <= ttlMs
}

/** 默认参数。 */
export const POLICY_DEFAULTS = Object.freeze({
  dailyCap: 300,
  ttlMs: 10 * 60 * 1000,
  delayMs: 300,
  // high 思考很慢：GLM-5.3-Flash + reasoning_effort: high 实测 3 轮/1229 字 prompt 要 ~33s
  // （reasoning_tokens ~1.7k），10s 会超时被掐（记 Error 且无建议）。默认 60s。
  timeoutMs: 60_000,
  // 输出上限要容得下「高思考」的 reasoning token：200 会被思考吃光导致 content 为空
  // （GLM-5.3-Flash + reasoning_effort: high 实测 finish=length、content=""）；默认 4096。
  maxTokens: 4096,
})
