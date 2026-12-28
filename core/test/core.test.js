import assert from 'node:assert/strict'
import { test } from 'node:test'

import { foldTurns, styleSamples, lastCompleteTurn } from '../turns.js'
import { buildRequest, systemPrompt, DEFAULTS } from '../prompt.js'
import { parseSuggestion, filterSuggestion, sanitize } from '../filter.js'
import { shouldPredict, createDailyCap, createGenerationGate, isFresh, dayKey } from '../policy.js'
import { normalizeForCompare, cjkRatio, truncateMiddle } from '../text.js'

const turns = [
  { userText: '帮我把登录页的表单校验补上', assistantText: '已补上邮箱和手机号校验。' },
  { userText: '旧版也有就先记录', assistantText: '好的，旧版问题记在 TODO 里了。' },
  { userText: '跑一下测试', assistantText: '42 个用例全过。' },
]

test('foldTurns：一问一答折叠，多条 assistant 文本合并', () => {
  const folded = foldTurns([
    { role: 'assistant', text: '会话恢复时的残片' },
    { role: 'user', text: '第一问' },
    { role: 'assistant', text: '第一段' },
    { role: 'assistant', text: '第二段' },
    { role: 'user', text: '' },
    { role: 'user', text: '第二问' },
    { role: 'assistant', text: '' },
  ])
  assert.deepEqual(folded, [
    { userText: '第一问', assistantText: '第一段\n第二段' },
    { userText: '第二问', assistantText: '' },
  ])
  assert.equal(lastCompleteTurn(folded), undefined)
  assert.equal(lastCompleteTurn(foldTurns([{ role: 'user', text: 'q' }, { role: 'assistant', text: 'a' }])).userText, 'q')
})

test('styleSamples：只取短消息、去重、排除斜杠命令、保持顺序', () => {
  const samples = styleSamples([
    ...turns,
    { userText: '/compact', assistantText: '' },
    { userText: '跑一下测试', assistantText: '' },
    { userText: 'x'.repeat(60), assistantText: '' },
    { userText: '继续\n下一行', assistantText: '' },
    { userText: '<system-reminder>\n[SYSTEM NOTIFICATION] 任务完成', assistantText: '收到' },
  ])
  assert.deepEqual(samples, ['帮我把登录页的表单校验补上', '旧版也有就先记录', '跑一下测试'])
  assert.deepEqual(styleSamples(turns, { max: 1 }), ['跑一下测试'])
})

test('foldTurns：以 user 角色注入的系统提醒不算人话', () => {
  const folded = foldTurns([
    { role: 'user', text: '修一下登录' },
    { role: 'assistant', text: '修好了。' },
    { role: 'user', text: '<system-reminder>任务已完成</system-reminder>' },
    { role: 'assistant', text: '还有别的吗？' },
  ])
  assert.deepEqual(folded, [{ userText: '修一下登录', assistantText: '修好了。\n还有别的吗？' }])
})

test('buildRequest：额外风格样本补位，注入文本不进样本', () => {
  const request = buildRequest(
    [{ userText: '继续', assistantText: '好的。' }],
    {},
    ['<system-reminder>通知</system-reminder>', '帮我把登录页的表单校验补上', '继续', '旧版也有就先记录'],
  )
  assert.deepEqual([...request.user.matchAll(/^- (.+)$/gm)].map((m) => m[1]), ['继续', '帮我把登录页的表单校验补上', '旧版也有就先记录'])
})

test('buildRequest：有风格样本才带 <style_samples>，对话含刚结束的一轮', () => {
  const request = buildRequest(turns)
  assert.match(request.user, /<style_samples>\n- 帮我把登录页的表单校验补上/)
  assert.match(request.user, /用户：跑一下测试\n助手：42 个用例全过。/)
  assert.match(request.system, new RegExp(`不超过 ${DEFAULTS.maxChars} 个字`))
  assert.equal(request.turns, 3)

  const bare = buildRequest([{ userText: 'x'.repeat(80), assistantText: 'y' }])
  assert.doesNotMatch(bare.user, /<style_samples>/)
  assert.match(systemPrompt(40), /不超过 40 个字/)
})

test('buildRequest：超长回答掐头去尾，总长封顶', () => {
  const long = '开'.repeat(500) + '中'.repeat(2000) + '尾'.repeat(500)
  const request = buildRequest([{ userText: 'q', assistantText: long }], { totalMaxChars: 1500 })
  assert.match(request.user, /开{200}…/)
  assert.match(request.user, /尾{500}/)
  assert.ok(request.user.length < 1700)
})

test('parseSuggestion：JSON / null / 围栏 / 标签 / 裸文本 / 嵌入', () => {
  assert.deepEqual(parseSuggestion('{"suggestion":"继续"}'), { text: '继续', parsedAs: 'json' })
  assert.deepEqual(parseSuggestion('{"suggestion": null}'), { text: null, reason: 'model_null', parsedAs: 'json' })
  assert.equal(parseSuggestion('{"suggestion": "跑测试",}').text, '跑测试')
  assert.equal(parseSuggestion('```json\n{"suggestion":"好"}\n```').text, '好')
  assert.equal(parseSuggestion('好的。<next>提交吧</next>').text, '提交吧')
  assert.equal(parseSuggestion('我觉得是 {"suggestion":"先看 diff"} 这句').text, '先看 diff')
  assert.equal(parseSuggestion('  直接发吧  ').text, '直接发吧')
  assert.equal(parseSuggestion('<think>思考</think>{"suggestion":"继续"}').text, '继续')
  assert.deepEqual(parseSuggestion('   '), { text: null, reason: 'empty', parsedAs: 'text' })
  assert.deepEqual(parseSuggestion('[1,2]'), { text: '[1,2]', parsedAs: 'text' })
})

test('filterSuggestion：弃权标记、旁白、markdown、列表都丢', () => {
  assert.equal(filterSuggestion('NONE').ok, false)
  assert.equal(filterSuggestion('无').reason, 'none')
  assert.equal(filterSuggestion('（这里没有合适的建议）').reason, 'meta')
  assert.equal(filterSuggestion('**继续**').reason, 'formatting')
  assert.equal(filterSuggestion('## 标题').reason, 'formatting')
  assert.equal(filterSuggestion('1. 先跑测试\n2. 再提交').reason, 'multi_line')
  assert.equal(filterSuggestion('- 先跑测试').reason, 'formatting')
})

test('filterSuggestion：标签前缀与引号剥掉，折行拼接', () => {
  assert.equal(filterSuggestion('suggestion: 跑一下测试').text, '跑一下测试')
  assert.equal(filterSuggestion('建议：继续').text, '继续')
  assert.equal(filterSuggestion('“提交吧”').text, '提交吧')
  assert.equal(filterSuggestion('把登录页的校验\n也加到注册页').text, '把登录页的校验也加到注册页')
  assert.equal(filterSuggestion('run the tests\nfor auth').text, 'run the tests for auth')
})

test('filterSuggestion：助手口吻、错误文本、超长、撞车、语言不对路', () => {
  assert.equal(filterSuggestion('我来帮你跑测试').reason, 'agent_voice')
  assert.equal(filterSuggestion("I'll run the tests now").reason, 'agent_voice')
  assert.equal(filterSuggestion('好的，继续', { turns }).ok, true)
  assert.equal(filterSuggestion('API error: please retry').reason, 'error_text')
  assert.equal(filterSuggestion('长'.repeat(81)).reason, 'too_long')
  assert.equal(filterSuggestion('跑一下测试！', { turns }).reason, 'recent_repeat')
  assert.equal(filterSuggestion('Run the test suite again please', { turns }).reason, 'language_mismatch')
  assert.equal(filterSuggestion('Run the test suite again', { turns: [{ userText: 'run tests' }] }).ok, true)
})

test('sanitize：一步到位', () => {
  assert.deepEqual(sanitize('{"suggestion": null}'), { text: null, reason: 'model_null', parsedAs: 'json' })
  assert.deepEqual(sanitize('```json\n{"suggestion":"提交吧"}\n```'), { text: '提交吧', reason: null, parsedAs: 'json' })
  assert.equal(sanitize('我来修').reason, 'agent_voice')
})

test('shouldPredict：只预测正常结束的完整回合', () => {
  assert.equal(shouldPredict({ enabled: true, reasonKind: 'completed', turnCount: 2 }).ok, true)
  assert.equal(shouldPredict({ enabled: false, reasonKind: 'completed', turnCount: 2 }).reason, 'disabled')
  assert.equal(shouldPredict({ enabled: true, reasonKind: 'aborted', turnCount: 2 }).reason, 'not_completed')
  assert.equal(shouldPredict({ enabled: true, reasonKind: 'completed', stopHookActive: true, turnCount: 2 }).reason, 'continuation')
  assert.equal(shouldPredict({ enabled: true, turnCount: 0 }).reason, 'no_context')
})

test('createDailyCap：到顶拒绝、跨天清零、读写走注入', () => {
  let stored = { date: '2000-01-01', count: 5 }
  const cap = createDailyCap(() => stored, (next) => { stored = next }, 2)
  assert.equal(cap.tryAcquire().granted, true)
  assert.equal(cap.tryAcquire().granted, true)
  assert.deepEqual(cap.tryAcquire(), { granted: false, count: 2 })
  assert.equal(cap.used(), 2)
  assert.equal(dayKey(new Date(2026, 0, 5)), '2026-01-05')
})

test('createGenerationGate / isFresh', () => {
  const gate = createGenerationGate()
  const ticket = gate.bump('s1')
  assert.equal(gate.isCurrent('s1', ticket), true)
  gate.bump('s1')
  assert.equal(gate.isCurrent('s1', ticket), false)
  assert.equal(gate.take('s2'), 0)
  assert.equal(isFresh(Date.now() - 1000, 2000), true)
  assert.equal(isFresh(Date.now() - 5000, 2000), false)
})

test('text 工具', () => {
  assert.equal(normalizeForCompare(' 跑一下 测试！'), '跑一下测试')
  assert.equal(cjkRatio('跑测试 abc'), 0.5)
  assert.equal(cjkRatio('!!!'), 0)
  assert.equal(truncateMiddle('abcdefgh', 2, 2), 'ab…gh')
  assert.equal(truncateMiddle('abc', 2, 2), 'abc')
})
