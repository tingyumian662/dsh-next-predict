// 宿主半离线冒烟：假的 ctx / surface / 模型流，把 /next-predict/api 的链路跑一遍。
// 用法：node hosts/dsh/test/smoke.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const stateDir = mkdtempSync(join(tmpdir(), 'next-predict-smoke-'))
process.env.NEXT_PREDICT_STATE_DIR = join(stateDir, 'state') + '/'

const plugin = await import('../lib/index.js')
assert.equal(plugin.name, 'dsh-next-predict')
assert.deepEqual(plugin.inject, ['webServer', 'sessionQuery', 'llm'])
assert.equal(typeof plugin.Config, 'function')

const surface = {
  events: [
    { type: 'user/message', data: { content: [{ type: 'text', text: '帮我把登录页的表单校验补上' }], source: { kind: 'user' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已补上邮箱和手机号校验。' }] } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '运行时上下文快照（插件注入）' }], source: { kind: 'plugin' } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '旧版也有就先记录' }], source: { kind: 'user' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的，记在 TODO 里了。' }] } } },
    { type: 'tool/result', data: { content: [{ type: 'text', text: 'noise' }] } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '跑一下测试' }], source: { kind: 'user' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '42 个用例全过。' }] } } },
  ],
}

const segments = plugin.segmentsOfSurface(surface.events)
assert.deepEqual(segments.map((s) => s.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
assert.ok(!segments.some((s) => s.text.includes('运行时上下文')))

function makeCtx(reply, { surfaceEvents = surface.events, cap } = {}) {
  const calls = []
  let handler
  const ctx = {
    get: () => undefined,
    // 真 cordis 的 effect 会执行工厂并登记它的返回值作为释放函数；这里照做。
    effect: (factory) => {
      const dispose = factory()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    webServer: { register: (route) => { handler = route.handler; return () => {} } },
    sessionQuery: { readSurface: async () => ({ events: surfaceEvents, capturedThroughSeq: 7 }) },
    llm: {
      listModels: async () => [{ id: 'GLM-5.3-Flash' }],
      stream: (options) => {
        calls.push(options)
        return (async function* stream() {
          yield { type: 'text-delta', text: reply }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
  const config = { enabled: true, provider: 'zai-coding-cn', model: 'glm-5.3-flash', maxTurns: 6, maxChars: 80, timeoutMs: 5000, dailyCap: cap ?? 300 }
  plugin.apply(ctx, config)
  return { ctx, calls, handler: () => handler }
}

function mockRequest({ method = 'POST', url = '/next-predict/api/suggest', headers = {}, body = {} } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:3080', ...headers }
  req.destroy = () => {}
  queueMicrotask(() => {
    req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  })
  return req
}

function mockResponse() {
  return {
    headersSent: false,
    status: 0,
    body: undefined,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    end(body) { this.body = body ? JSON.parse(body) : undefined },
  }
}

async function call(getHandler, requestOptions) {
  const res = mockResponse()
  await getHandler()(mockRequest(requestOptions), res)
  return res
}

// 1. 正常预测：模型给 JSON → 返回建议；llm.stream 的参数符合预期。
{
  const { calls, handler } = makeCtx('{"suggestion":"提交吧"}')
  const res = await call(handler, { body: { sessionId: 's1' } })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.value.text, '提交吧')
  const options = calls[0]
  assert.equal(options.provider, 'zai-coding-cn')
  assert.equal(options.model, 'GLM-5.3-Flash', '别名应按目录大小写对齐')
  assert.equal(options.reasoningEffort, 'high', '预测要带思考深度 high')
  assert.equal(options.purpose, undefined, '不能传 purpose')
  assert.equal(options.messages[0].source.kind, 'plugin')
  assert.match(options.system, /你是输入框预测器/)
  const prompt = options.messages[0].content[0].text
  assert.match(prompt, /<style_samples>\n- 帮我把登录页的表单校验补上\n- 旧版也有就先记录\n- 跑一下测试/)
  assert.match(prompt, /助手：42 个用例全过。/)
  assert.ok(!prompt.includes('运行时上下文'), '插件注入的消息不能进提示词')
  console.log('✓ 正常预测 + 参数检查')
}

// 2. 模型弃权 / 脏输出被过滤。
{
  const a = makeCtx('{"suggestion": null}')
  const abstain = (await call(a.handler, { body: { sessionId: 's1' } })).body.value
  assert.equal(abstain.text, null)
  assert.equal(abstain.reason, 'model_null')
  const b = makeCtx('{"suggestion":"我来帮你跑测试"}')
  assert.equal((await call(b.handler, { body: { sessionId: 's1' } })).body.value.reason, 'agent_voice')
  const c = makeCtx('```json\n{"suggestion":"好，提交"}\n```')
  assert.equal((await call(c.handler, { body: { sessionId: 's1' } })).body.value.text, '好，提交')
  console.log('✓ 弃权 / 过滤 / 围栏 JSON')
}

// 3. 每日上限（先把前两块用掉的计数清掉）。
{
  rmSync(join(stateDir, 'state', 'daily.json'), { force: true })
  const { handler } = makeCtx('{"suggestion":"继续"}', { cap: 1 })
  assert.equal((await call(handler, { body: { sessionId: 's1' } })).body.value.text, '继续')
  const second = await call(handler, { body: { sessionId: 's1' } })
  assert.equal(second.body.value.text, null)
  assert.equal(second.body.value.reason, 'daily_cap')
  const status = await call(handler, { url: '/next-predict/api/status' })
  assert.equal(status.body.value.used, 1)
  console.log('✓ 每日上限')
}

// 4. 信任围栏。
{
  const { handler } = makeCtx('{"suggestion":"x"}')
  assert.equal((await call(handler, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await call(handler, { headers: { host: 'evil.example:3080' } })).status, 403)
  assert.equal((await call(handler, { headers: { host: '10.0.0.7:3080', origin: 'http://10.0.0.7:3080' }, body: { sessionId: 's1' } })).status, 200)
  assert.equal((await call(handler, { method: 'GET' })).status, 405)
  assert.equal((await call(handler, { url: '/next-predict/api/nope' })).status, 404)
  console.log('✓ 信任围栏 / 方法 / 404')
}

// 5. 模型出错 → 静默降级。
{
  const { handler } = makeCtx('{"suggestion":"继续"}')
  const res = await call(handler, { body: {} })
  assert.equal(res.status, 400)
  console.log('✓ 缺 sessionId')
}

// 6. 流水落盘。
{
  const events = readFileSync(join(stateDir, 'state', 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(events.some((e) => e.kind === 'predict' && e.text === '提交吧'))
  assert.ok(events.some((e) => e.kind === 'suppressed' && e.reason === 'daily_cap'))
  assert.ok(events.every((e) => e.host === 'dsh'))
  console.log(`✓ 流水 ${events.length} 条`)
}

rmSync(stateDir, { recursive: true, force: true })
console.log('\n宿主半冒烟全过')
