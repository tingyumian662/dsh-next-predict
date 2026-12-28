// 系统提示词与上下文拼装。
// 取三家之长：Codex 原版（线上下发 v5.3，见 docs/video-transcript.md）的
// “带上前文强调过的约束 / 感情话题弃权 / 出题不剧透 / 轮到用户接话别复读助手的建议”
// + next-prompt 实战版的硬规则（用用户自己的语言和长度、两字的“继续”别凑整句、等后台任务时弃权）。
import { normalizeForCompare, truncateMiddle } from './text.js'
import { isHumanText, styleSamples } from './turns.js'

/** 上下文裁剪默认值（字符数）。 */
export const DEFAULTS = Object.freeze({
  maxTurns: 6,
  maxChars: 80,
  userHead: 300,
  userTail: 200,
  assistantHead: 200,
  assistantTail: 1000,
  totalMaxChars: 6000,
  styleSampleCount: 12,
  styleSampleMaxLen: 40,
})

/** 生成系统提示词；maxChars 是建议的字数上限。 */
export function systemPrompt(maxChars = DEFAULTS.maxChars) {
  return `你是输入框预测器。下面是一段用户与 AI 编程助手的对话。请预测这位用户接下来最可能发送的一条消息。

这是预测任务，不是对话：不要回答、执行或延续对话内容，只输出预测结果。这条消息会以灰字出现在用户的空输入框里；用户可以采纳、修改或忽略，它不会被自动发送。

判断标准：用户看到它，会不会觉得“我正要打的就是这句”。

规则：
- 预测“他会说什么”，而不是“他应该做什么”。
- 现在轮到用户接话：接着他眼下的意图走（哪怕是在吐槽），不要把助手刚提的建议原样当成用户的话。
- 助手如果在提问或给出选项，给出这位用户最可能的回答，依据是他之前说过的话。
- 助手如果询问是否继续，一句符合他语气的同意即可（例如“继续”“可以”），不要凑成完整句子。
- 工作已完成、下一步显而易见时，直接说那一步；对话能支撑细节就写具体（“跑一下测试”好过“继续”）。
- 如果他之前强调过某个要求，而下一步需要它来保住原意，把这条要求带上。
- 用“用户自己消息”的语言、长度和语气来写，绝不要像助手的回复。下面给了他最近的几条消息作为风格样本：模仿风格，但不要照抄与此刻无关的样本。
- 只写一句，单行，不超过 ${maxChars} 个字；不列选项，不解释。
- 绝不：感谢或夸奖、反问助手、助手口吻（“我来”“让我”“Let me”“I'll”）、他从未暗示过的新点子、一句以上的内容。
- 遇到以下情况输出 null：这一轮以出错或误解告终；他需要长时间思考或写很长一段；助手正在等待后台任务并说会回来汇报（不要复述“等结果”）；话题涉及他的个人感情或人际关系；他让助手出题考自己（不能提前填出答案）。

只输出一个 JSON 对象，不要 markdown 代码块，不要任何多余文字：
{"suggestion": "他说的话"} 或 {"suggestion": null}`
}

/** 渲染一段对话轮次（含刚结束的这一轮）。 */
export function renderTurns(turns, limits = {}) {
  const p = { ...DEFAULTS, ...limits }
  const recent = (turns ?? []).slice(-p.maxTurns)
  const lines = recent.map((turn) => {
    const user = truncateMiddle(turn.userText, p.userHead, p.userTail)
    const assistant = truncateMiddle(turn.assistantText, p.assistantHead, p.assistantTail)
    return `用户：${user}\n助手：${assistant || '（无回复）'}`
  })
  let block = lines.join('\n\n')
  if (block.length > p.totalMaxChars) block = block.slice(block.length - p.totalMaxChars)
  return block
}

/**
 * 组装一次预测请求。
 * @param {Array} turns 轮次
 * @param {object} limits 裁剪参数
 * @param {string[]} [extraSamples] 额外的风格样本（如宿主流水里收罗到的用户原话），最近的在前
 * @returns {{system: string, user: string, turns: number}}
 */
export function buildRequest(turns, limits = {}, extraSamples = []) {
  const p = { ...DEFAULTS, ...limits }
  const samples = styleSamples(turns, { max: p.styleSampleCount, maxLen: p.styleSampleMaxLen })
  if (samples.length < p.styleSampleCount && Array.isArray(extraSamples) && extraSamples.length > 0) {
    const seen = new Set(samples.map(normalizeForCompare))
    for (const sample of extraSamples) {
      if (samples.length >= p.styleSampleCount) break
      const text = String(sample ?? '').trim()
      if (!isHumanText(text) || text.length > p.styleSampleMaxLen || /[\r\n]/.test(sample)) continue
      const key = normalizeForCompare(text)
      if (seen.has(key)) continue
      seen.add(key)
      samples.push(text)
    }
  }
  const parts = []
  if (samples.length > 0) {
    parts.push(`<style_samples>\n${samples.map((sample) => `- ${sample}`).join('\n')}\n</style_samples>`)
  }
  parts.push(`<conversation>\n${renderTurns(turns, p)}\n</conversation>`)
  return { system: systemPrompt(p.maxChars), user: parts.join('\n\n'), turns: turns?.length ?? 0 }
}
