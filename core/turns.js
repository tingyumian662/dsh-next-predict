// 把宿主给的线性消息列表折成「一问一答」轮次，并抽取风格样本。
import { normalizeForCompare } from './text.js'

/**
 * 中立消息形态（各宿主先把自己的 transcript 转成这个）：
 *   { role: 'user' | 'assistant', text: string }
 */

/**
 * 折叠轮次：一条 user 之后、下一条 user 之前的所有 assistant 文本并成该轮回答。
 * 开头若是没有对应提问的 assistant 文本（如恢复会话时的残片），单独成一段不计入。
 * @param {{role: string, text: string}[]} messages
 * @returns {{userText: string, assistantText: string}[]}
 */
export function foldTurns(messages) {
  const turns = []
  for (const message of messages ?? []) {
    const text = (message.text ?? '').trim()
    if (message.role === 'user') {
      // 以 user 角色注入的系统提醒/通知不折进对话。
      if (text.length === 0 || !isHumanText(text)) continue
      turns.push({ userText: text, assistantText: '' })
    } else if (message.role === 'assistant') {
      if (text.length === 0) continue
      const current = turns[turns.length - 1]
      if (current === undefined) continue
      current.assistantText = current.assistantText ? `${current.assistantText}\n${text}` : text
    }
  }
  return turns
}

/** 最后一个完整轮次：有提问且回答非空。用于判断“这一轮是否正常结束”。 */
export function lastCompleteTurn(turns) {
  const last = turns[turns.length - 1]
  if (last === undefined) return undefined
  return last.assistantText.trim().length > 0 ? last : undefined
}

/**
 * 是不是人打出来的话：宿主会以 user 角色注入系统提醒、任务通知之类，不算。
 * @param {string} text
 */
export function isHumanText(text) {
  const head = String(text ?? '').trimStart()
  if (head === '') return false
  return !/^<(system-reminder|task-notification|system-notification)\b/i.test(head) && !/^\[SYSTEM NOTIFICATION\b/.test(head)
}

/**
 * 风格样本：用户自己最近的短消息，去重，保持时间顺序。
 * 纯命令（"/xxx"）、过长、或像粘贴进来的大段文本都不算。
 * @returns {string[]}
 */
export function styleSamples(turns, { max = 12, maxLen = 40 } = {}) {
  const seen = new Set()
  const samples = []
  for (const turn of [...(turns ?? [])].reverse()) {
    const text = turn.userText.trim()
    if (!isHumanText(text) || text.length > maxLen) continue
    if (/^\/\S+$/.test(text)) continue
    if (/[\r\n]/.test(text)) continue
    const key = normalizeForCompare(text)
    if (key.length === 0 || seen.has(key)) continue
    seen.add(key)
    samples.push(text)
    if (samples.length >= max) break
  }
  return samples.reverse()
}
