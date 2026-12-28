// 文本小工具：两边宿主共用，无任何依赖。

/** 比对用的归一化：小写、去空白、去常见标点。 */
export function normalizeForCompare(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** CJK 字符占比（只数字母/汉字类字符，忽略空白与标点）。 */
export function cjkRatio(text) {
  const chars = Array.from(String(text ?? '')).filter((ch) => /[\p{L}\p{N}]/u.test(ch))
  if (chars.length === 0) return 0
  const cjk = chars.filter((ch) => /\p{Script=Han}/u.test(ch)).length
  return cjk / chars.length
}

/** 掐头去尾：超长时保留开头 head 个字符 + 省略号 + 结尾 tail 个字符。 */
export function truncateMiddle(text, head, tail) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length <= head + tail + 1) return chars.join('')
  return `${chars.slice(0, head).join('').trimEnd()}…${chars.slice(chars.length - tail).join('').trimStart()}`
}

/** 折叠多行文本：去首尾空白、把连续空白压成单字符。 */
export function squash(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/** 是否只有一个非空行（去掉空行后）。 */
export function nonEmptyLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}
