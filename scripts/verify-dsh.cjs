// Run with DSH Desktop's Electron in Node mode. No profile, network, or live tools.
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
const dsh = createRequire(path.join(anchor, 'package.json'))
const { Context } = dsh('@deepseek-ai/cordis')
const { agentEvents } = dsh('@deepseek-ai/dsh-agent')
const { bundlePatchPaths, loadOverlayPatches, composeEntries } = dsh('@deepseek-ai/dsh-app-boot')
const {
  AssistantStreamAccumulator, BlockAssembler, expandAssistantStream,
  LlmAdapter, LlmError, LlmRuntime, markAgentLoopRequest,
} = dsh('@deepseek-ai/dsh-llm')

const route = { provider: 'offline', model: 'glm-local' }
const text = (index, text) => ({ type: 'text-delta', index, text })
const stop = { type: 'finish', reason: { kind: 'stop' } }

// Capture upstream iteration, including a cancellation without any further reads.
class FixtureAdapter extends LlmAdapter {
  async *stream(options) {
    const fixture = this.fixture
    fixture.request = options
    try {
      for (const chunk of fixture.chunks) {
        fixture.read++
        yield chunk
      }
    } finally {
      fixture.closed = true
    }
  }
}

async function verify() {
  const manifest = require(path.join(root, 'package.json'))
  const local = createRequire(path.join(root, 'package.json'))
  const patches = bundlePatchPaths(root, manifest.dsh.bundle).flatMap(file => loadOverlayPatches('dsh', file))
  const row = composeEntries([patches]).find(row => row.name === manifest.name)
  assert.ok(row && !row.disabled, 'Missing active plugin row in cordis.patch.yml')
  const plugin = local(row.name)
  const { guardBackend, getNativeLoadError } = local(row.name + '/guard')
  if (existsSync(path.join(root, 'prebuilds', process.platform + '-' + process.arch, 'reasoning-guard.node'))) {
    assert.equal(guardBackend, 'rust', getNativeLoadError()?.message)
  }
  console.log('PASS scanner backend in DSH: ' + guardBackend)
  const ctx = new Context()
  const adapter = new FixtureAdapter()
  const events = []
  const session = { id: 'offline', append(type) { events.push(type) } }
  const agent = agentEvents(ctx, { id: session.id, session })
  const recover = failure => agent.waterfall('agent/request-error', {
    turn: 1, step: 1, provider: route.provider, failure,
    retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    signal: new AbortController().signal,
  }, async () => undefined)

  async function run(chunks, messages = [], prepared = false) {
    const fixture = adapter.fixture = { chunks, read: 0, closed: false }
    const request = Object.freeze({ ...route, messages, signal: new AbortController().signal })
    const stream = prepared
      ? (await ctx.llm.prepareCall(route)).stream(markAgentLoopRequest(request))
      : ctx.llm.stream(request)
    const blocks = new BlockAssembler()
    const log = new AssistantStreamAccumulator()
    const delivered = []
    for await (const chunk of stream) {
      const snapshot = log.push({ time: Date.now(), chunk })
      blocks.push(snapshot.chunk)
      delivered.push(chunk)
    }
    assert.ok(fixture.closed, 'DSH adapter should be closed after a stream')
    assert.deepEqual(expandAssistantStream(log.snapshot()).map(item => item.chunk), delivered)
    assert.equal(delivered.filter(item => item.type === 'finish').length, 1)
    return { blocks, delivered, fixture }
  }

  try {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter([route.provider], adapter)
    // Only the retry policy's session storage and agent registry are in-memory fixtures.
    ctx.provide('agents', {})
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => ({}) }) })
    await ctx.plugin(dsh('@deepseek-ai/dsh-llm-retry'))
    const mounted = ctx.plugin(plugin, row.config)
    await mounted
    const reasoning = { type: 'reasoning', text: 'fixture <think>' }
    const answer = { type: 'text', text: '示例 `<think>`' }
    const tool = { type: 'tool-call', id: 'call-1', name: 'echo', arguments: '{"text":"<think>"}' }
    const replayState = {
      response: { kind: 'deepseek-messages', version: 1, model: route.model },
      blocks: [{ type: 'reasoning', signature: 'fixture' }, { type: 'text' }, { type: 'tool-call' }],
    }
    const first = await run([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: reasoning.text },
      { type: 'block-end', index: 0, block: reasoning },
      text(1, answer.text),
      { type: 'block-end', index: 1, block: answer },
      { type: 'block-start', index: 2, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 2, id: tool.id, name: tool.name, argumentsDelta: '' },
      { type: 'tool-call-delta', index: 2, id: tool.id, argumentsDelta: '{ "text": "<think>" }' },
      { type: 'block-end', index: 2, block: tool },
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
      { type: 'finish', reason: { kind: 'tool-calls' }, replayState },
    ])
    assert.equal(first.blocks.finish.kind, 'tool-calls')
    assert.deepEqual(first.blocks.blocks(), [reasoning, answer, tool])
    assert.deepEqual(first.blocks.replayState, replayState)
    assert.equal(first.blocks.usage.outputTokens, 2)
    console.log('PASS DSH bundle, Cordis, LlmRuntime, reasoning, text, tool JSON and replay')

    const history = first.blocks.message({ ...route, replayState })
    const leak = [text(0, 'OK<thi'), text(0, 'nk>fixture-secret'), { type: 'block-end', index: 1, block: tool }, stop]
    const blocked = await run(leak, [history], true)
    assert.deepEqual(blocked.fixture.request.messages[0].source.replayState, replayState)
    assert.equal(blocked.fixture.read, 2, 'Adapter consumed a chunk after the leaked marker')
    assert.deepEqual(blocked.blocks.blocks(), [{ type: 'text', text: 'OK' }])
    assert.equal(blocked.blocks.replayState, undefined)
    assert.equal(blocked.blocks.finish.kind, 'error')
    assert.doesNotMatch(JSON.stringify(blocked.delivered), /<thi|fixture-secret|call-1/)
    const failure = blocked.blocks.finish.failure
    assert.equal(failure.code, 'REASONING_STATE_LEAK')
    assert.equal(LlmError.fromFailure(failure).message, "你的模型glm-local疑似遇到'thinking 状态溢出'已为你停止输出")
    const mixed = await run([text(0, 'OK'), { type: 'reasoning-delta', index: 0, text: 'fixture-secret' }, stop])
    assert.equal(mixed.blocks.finish.failure.code, 'REASONING_STREAM_BROKEN')
    assert.doesNotMatch(JSON.stringify(mixed.delivered), /fixture-secret/)
    console.log('PASS prepared Agent call, early adapter close, safe error and mixed-index detection')

    assert.equal(await recover(failure), undefined)
    assert.equal(await recover(mixed.blocks.finish.failure), undefined)
    assert.deepEqual(events, [])
    assert.deepEqual(await recover({ code: 'TIMEOUT', message: 'offline' }), { kind: 'retry' })
    assert.deepEqual(events, ['llm/retry', 'llm/retry-started'])
    console.log('PASS agent/request-error with real DSH llm-retry in always mode')

    await mounted.dispose()
    assert.deepEqual((await run(leak)).delivered, leak)
    assert.deepEqual(await recover(failure), { kind: 'retry' })
    console.log('PASS Cordis unload restores both stream and retry behavior')
  } finally {
    await ctx.fiber.dispose()
  }
}

verify().catch(error => {
  console.error(error)
  process.exitCode = 1
})
