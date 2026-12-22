// DSH Desktop's pi-ai OpenAI-compatible provider. Every response is generated in memory.
// Arguments: [unpacked plugin directory] [DSH installation or app.asar/dsh directory]
const assert = require('node:assert/strict')
const { existsSync } = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'))
const install = path.resolve(process.argv[3] || process.env.DSH_INSTALL_DIR || path.dirname(process.execPath))
const anchor = [install, path.join(install, 'resources', 'app.asar', 'dsh')]
  .find(dir => existsSync(path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-llm', 'package.json')))
if (!anchor) throw new Error('Use DSH Desktop with ELECTRON_RUN_AS_NODE=1 or set DSH_INSTALL_DIR to an unpacked DSH runtime.')

const model = {
  provider: 'offline', id: 'glm-local', name: 'GLM fixture', api: 'openai-completions',
  baseUrl: 'https://offline.invalid/v1', reasoning: true, input: ['text'],
  contextWindow: 8192, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}
let fixture
async function offlineFetch(url, init) {
  assert.equal(String(url), model.baseUrl + '/chat/completions')
  fixture.request = JSON.parse(init.body)
  assert.equal(fixture.request.stream, true)
  fixture.count++
  const lines = [...fixture.deltas, {}].map((delta, i) => 'data: ' + JSON.stringify({
    id: 'offline', object: 'chat.completion.chunk', model: model.id, created: 1,
    choices: [{ index: 0, delta, finish_reason: i === fixture.deltas.length ? fixture.finish : null }],
  }) + '\n\n')
  const bytes = new TextEncoder().encode(lines.join('') + 'data: [DONE]\n\n')
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
      controller.close()
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

// Standalone process only. Even an SDK ignoring the supplied fetch cannot open a socket.
globalThis.fetch = offlineFetch
require('node:net').Socket.prototype.connect = () => { throw new Error('No network allowed in this offline test') }
const dsh = createRequire(path.join(anchor, 'package.json'))
const { Context } = dsh('@deepseek-ai/cordis')
const { LlmRuntime, BlockAssembler, createToolResultMessage } = dsh('@deepseek-ai/dsh-llm')
const { PiAiAdapter } = dsh('@deepseek-ai/dsh-llm-pi-ai')
const api = require(path.join(anchor, 'node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js'))
const piProvider = {
  id: model.provider, name: model.provider, getModels: () => [model],
  auth: { apiKey: {
    name: 'offline',
    resolve: async () => ({ auth: { apiKey: 'offline-fixture' }, source: 'test' }),
  } },
  streamSimple: (m, context, options) => api.streamSimple(m, context, { ...options, fetch: offlineFetch }),
}
const profiles = new Map([[model.provider, {
  provider: model.provider, displayName: model.provider, piProvider,
  modelErrors: new Map(), configuredMaxTokens: new Map(), streamIdleTimeoutMs: 3000,
  maxRequestImageBytes: 1000000, requestImageBudgetCount: 1,
}]])
async function verify() {
  const ctx = new Context()
  const user = { role: 'user', content: [{ type: 'text', text: 'offline fixture' }] }
  async function run(deltas, finish = 'stop', messages = [user]) {
    fixture = { deltas, count: 0, finish }
    const blocks = new BlockAssembler()
    const delivered = []
    for await (const item of ctx.llm.stream({
      provider: model.provider, model: model.id,
      messages,
    })) {
      delivered.push(item)
      blocks.push(item)
    }
    assert.equal(fixture.count, 1, JSON.stringify(blocks.finish))
    return { blocks, delivered }
  }
  try {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter([model.provider], new PiAiAdapter({
      profiles: () => profiles, auth: { authContext: { env: {} } },
      resolveApiKey: async () => 'offline-fixture',
    }))
    await ctx.plugin(require(root))
    for (const field of ['reasoning_content', 'reasoning', 'reasoning_text']) {
      const normal = await run([{ [field]: '推理<think>', content: '回答' }, { content: '。' }])
      assert.equal(normal.blocks.finish.kind, 'stop', JSON.stringify(normal.blocks.finish))
      assert.deepEqual(normal.blocks.blocks(), [
        { type: 'reasoning', text: '推理<think>' }, { type: 'text', text: '回答。' },
      ])
      const leak = await run([{ [field]: '推理', content: 'OK<thi' }, { content: 'nk>draft' }, { content: 'after' }])
      assert.equal(leak.blocks.finish.failure?.code, 'REASONING_STATE_LEAK')
      assert.equal(leak.blocks.replayState, undefined)
      assert.doesNotMatch(JSON.stringify(leak.delivered), /<thi|draft|after/)
      console.log('PASS pi-ai OpenAI SSE ' + field + ' with content and split leak')
    }
    const start = { index: 0, id: 'call-1', type: 'function', function: { name: 'echo', arguments: '' } }
    const fragment = args => ({ tool_calls: [{ index: 0, function: { arguments: args } }] })
    const begin = { reasoning_content: '保留的推理', tool_calls: [start] }
    const first = await run([begin, fragment('{"text":"<thi'), fragment('nk>"}')], 'tool_calls')
    assert.equal(first.blocks.finish.kind, 'tool-calls', JSON.stringify(first.blocks.finish))
    assert.equal(first.blocks.blocks().at(-1).arguments, '{"text":"<think>"}')
    const message = first.blocks.message({
      model: model.id, provider: model.provider, replayState: first.blocks.replayState,
    })
    const result = createToolResultMessage({
      callId: 'call-1', content: [{ type: 'text', text: 'offline result' }], isError: false,
    })
    const second = await run([{ content: '已收到。' }], 'stop', [user, message, result])
    assert.equal(second.blocks.finish.kind, 'stop', JSON.stringify(second.blocks.finish))
    const replay = fixture.request.messages.find(item => item.role === 'assistant')
    assert.equal(replay.reasoning_content, '保留的推理')
    assert.doesNotMatch(JSON.stringify(replay.content), /保留的推理/)
    assert.equal(replay.tool_calls[0].id, 'call-1')
    assert.equal(fixture.request.messages.at(-1).tool_call_id, 'call-1')
    const blocked = await run([begin, fragment('{}<thi'), fragment('nk>draft')], 'tool_calls')
    assert.equal(blocked.blocks.finish.failure?.code, 'REASONING_STATE_LEAK')
    assert.doesNotMatch(JSON.stringify(blocked.delivered), /<thi|draft|call-1/)
    console.log('PASS tool SSE, follow-up request replay and polluted argument rejection')
  } finally {
    await ctx.fiber.dispose()
  }
}

verify().catch(error => {
  console.error(error)
  process.exitCode = 1
})
