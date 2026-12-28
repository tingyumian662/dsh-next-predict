// 模型输出的解析与过滤。思路来自 next-prompt 的 filter.go：宁可弃权，不展示脏建议。
import { cjkRatio, normalizeForCompare, nonEmptyLines } from './text.js'

/** 模型明确表示“没有建议”的各种写法。 */
const NONE_MARKERS = new Set(['none', 'null', 'nil', 'n/a', 'no suggestion', '无', '没有', '不预测', '跳过'])

/** 剥掉“suggestion:”这类标签前缀。 */
const LABEL_PREFIX = /^(?:suggestion|next|建议|下一句|预测|用户下一句)\s*[:：]\s*/i

/** 助手口吻（第一人称替用户干活）。 */
const AGENT_VOICE =
  /^(?:我来|让我|我会|我将|我已经|我已|我马上|我现在|接下来我|我已经帮|已完成|已修复|已为你|为您|let me|i'll|i will|i have|i've|i just|here's|here is|sure[,.!]|done[,.!])/i

/** 错误横幅类文本。 */
const ERROR_TEXT =
  /(api error|prompt is too long|request timed out|rate limit|context length|出错了|请求失败|无法完成|服务繁忙|network error)/i

const LIST_MARKER = /^\s*(?:[-*•]|\d+[.、)])\s+/
const MARKDOWN_HEADING = /^\s*#{1,6}\s/

/**
 * 从原始输出里解出候选文本（未过滤）。
 * 依次尝试：JSON 对象 → <next>…</next> → 去代码围栏 → 整行文本。
 * @returns {{text: string|null, reason?: string, parsedAs: 'json'|'tag'|'text'}}
 */
export function parseSuggestion(raw) {
  const output = String(raw ?? '').trim()
  if (output.length === 0) return { text: null, reason: 'empty', parsedAs: 'text' }

  // <think> 段落去掉（推理模型偶尔会带）。
  const visible = output.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()

  const json = tryJson(visible)
  if (json.handled) return pick(json)

  const tag = visible.match(/<next>([\s\S]*?)<\/next>/i)
  if (tag) return { text: tag[1].trim(), parsedAs: 'tag' }

  const unfenced = visible.replace(/^```[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i, '$1').trim()
  const jsonAfterFence = tryJson(unfenced)
  if (jsonAfterFence.handled) return pick(jsonAfterFence)

  // 裸文本里如果嵌着 {"suggestion": ...}，也认。
  const braceStart = unfenced.indexOf('{')
  const braceEnd = unfenced.lastIndexOf('}')
  if (braceStart >= 0 && braceEnd > braceStart) {
    const embedded = tryJson(unfenced.slice(braceStart, braceEnd + 1))
    if (embedded.handled) return pick(embedded)
  }

  return { text: unfenced, parsedAs: 'text' }
}

/** 去掉 tryJson 的内部标记，只留对外的字段（undefined 的不占位）。 */
function pick(result) {
  const picked = {}
  if (result.text !== undefined) picked.text = result.text
  if (result.reason !== undefined) picked.reason = result.reason
  picked.parsedAs = result.parsedAs
  return picked
}

/** @returns {{handled: boolean, text?: string|null, reason?: string, parsedAs?: string}} */
function tryJson(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    // 容忍尾逗号后再试一次（模型常见小毛病）。
    try {
      parsed = JSON.parse(text.replace(/,\s*([}\]])/g, '$1'))
    } catch {
      return { handled: false }
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { handled: false }
  const value = 'suggestion' in parsed ? parsed.suggestion : 'text' in parsed ? parsed.text : undefined
  if (value === null || value === undefined) return { handled: true, text: null, reason: 'model_null', parsedAs: 'json' }
  if (typeof value !== 'string') return { handled: true, text: null, reason: 'invalid_type', parsedAs: 'json' }
  return { handled: true, text: value.trim(), parsedAs: 'json' }
}

/**
 * 过滤一条候选。
 * @param {string} text
 * @param {{turns?: {userText: string}[], maxChars?: number}} options
 * @returns {{ok: true, text: string} | {ok: false, reason: string}}
 */
export function filterSuggestion(text, options = {}) {
  const maxChars = options.maxChars ?? 80
  let candidate = String(text ?? '').trim()

  if (candidate.length === 0) return { ok: false, reason: 'empty' }
  if (NONE_MARKERS.has(normalizeForCompare(candidate)) || NONE_MARKERS.has(candidate.toLowerCase())) {
    return { ok: false, reason: 'none' }
  }

  candidate = candidate.replace(LABEL_PREFIX, '').trim()
  // 整条被括号包住：多半是旁白。
  if (/^[（(][\s\S]*[）)]$/.test(candidate)) return { ok: false, reason: 'meta' }
  if (MARKDOWN_HEADING.test(candidate) || /\*\*/.test(candidate)) return { ok: false, reason: 'formatting' }

  const lines = nonEmptyLines(candidate)
  if (lines.length > 1) {
    if (lines.some((line) => LIST_MARKER.test(line))) return { ok: false, reason: 'multi_line' }
    // 单句被折成多行：中文直接拼接，其余用空格。
    candidate = cjkRatio(candidate) > 0.3 ? lines.join('') : lines.join(' ')
  }

  candidate = stripQuotes(candidate.replace(/`/g, '')).trim()
  if (candidate.length === 0) return { ok: false, reason: 'empty' }
  if (LIST_MARKER.test(candidate) || MARKDOWN_HEADING.test(candidate)) return { ok: false, reason: 'formatting' }
  if (ERROR_TEXT.test(candidate)) return { ok: false, reason: 'error_text' }
  if (AGENT_VOICE.test(candidate)) return { ok: false, reason: 'agent_voice' }

  const length = Array.from(candidate).length
  if (length > maxChars) return { ok: false, reason: 'too_long' }

  // 与用户最近说过的话撞车：没必要再建议一遍。
  const recent = (options.turns ?? []).slice(-2).map((turn) => normalizeForCompare(turn.userText))
  if (recent.includes(normalizeForCompare(candidate))) return { ok: false, reason: 'recent_repeat' }

  // 语言不对路：用户一直写中文，建议却是整句英文。
  const userTexts = (options.turns ?? []).slice(-6).map((turn) => turn.userText).join(' ')
  if (cjkRatio(userTexts) > 0.5 && cjkRatio(candidate) === 0 && length > 4) {
    return { ok: false, reason: 'language_mismatch' }
  }

  return { ok: true, text: candidate }
}

function stripQuotes(text) {
  const pairs = [
    ['“', '”'],
    ['‘', '’'],
    ['"', '"'],
    ["'", "'"],
    ['「', '」'],
  ]
  for (const [open, close] of pairs) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) return text.slice(1, -1).trim()
  }
  return text
}

/** 解析 + 过滤一步到位。 */
export function sanitize(raw, options = {}) {
  const parsed = parseSuggestion(raw)
  if (parsed.text === null) return { text: null, reason: parsed.reason ?? 'none', parsedAs: parsed.parsedAs }
  const filtered = filterSuggestion(parsed.text, options)
  return filtered.ok
    ? { text: filtered.text, reason: null, parsedAs: parsed.parsedAs }
    : { text: null, reason: filtered.reason, parsedAs: parsed.parsedAs }
}
