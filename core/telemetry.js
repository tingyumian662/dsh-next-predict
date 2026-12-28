// 事件流水：每次预测、采纳、抑制都追加一行 JSON，方便事后看命中率与额度。
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 建一个流水记录器。
 * @param {string} file events.jsonl 的绝对路径
 * @param {string} host 宿主名（dsh / zcode）
 */
export function createTelemetry(file, host) {
  let ready = false
  return {
    /**
     * @param {'predict'|'accepted'|'suppressed'|'skipped'|'error'} kind
     * @param {Record<string, unknown>} fields
     */
    log(kind, fields = {}) {
      try {
        if (!ready) {
          mkdirSync(dirname(file), { recursive: true })
          ready = true
        }
        appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), host, kind, ...fields })}\n`)
      } catch {
        // 流水写不进去不影响主流程。
      }
    },
  }
}
