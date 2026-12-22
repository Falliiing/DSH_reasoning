import { performance } from 'node:perf_hooks'
import {
  guardBackend,
  JavaScriptReasoningTagScanner,
  ReasoningTagScanner,
} from '../lib/reasoning-guard.js'

if (guardBackend !== 'rust') {
  throw new Error('Benchmark requires the Rust native backend')
}

const scenarios = [
  {
    name: 'plain streaming deltas',
    text: '普通流式输出 ordinary streaming text 🙂\n',
    iterations: 30000,
    fresh: false,
  },
  {
    name: 'mixed XML and Unicode',
    text: '<div>🙂</div> ordinary 中文文本\\path\n'.repeat(40),
    iterations: 3000,
    fresh: false,
  },
  {
    name: 'long markdown-like chunks',
    text: 'ordinary **text** 中文🙂 <div>\\path\n'.repeat(500),
    iterations: 500,
    fresh: false,
  },
  {
    name: 'late reasoning marker',
    text: `${'safe token 中文🙂 '.repeat(800)}<think>draft`,
    iterations: 500,
    fresh: true,
  },
]

function measure(Scanner, scenario) {
  for (let index = 0; index < 50; index += 1) {
    const scanner = new Scanner()
    scanner.push(scenario.text)
  }

  let scanner = scenario.fresh ? undefined : new Scanner()
  let checksum = 0
  const start = performance.now()
  for (let index = 0; index < scenario.iterations; index += 1) {
    if (scenario.fresh) scanner = new Scanner()
    const result = scanner.push(scenario.text)
    checksum += result.safe.length + (result.violation?.length ?? 0)
  }
  const elapsed = performance.now() - start
  return { elapsed, checksum }
}

const results = scenarios.map(scenario => {
  const javascript = measure(JavaScriptReasoningTagScanner, scenario)
  const rust = measure(ReasoningTagScanner, scenario)
  if (javascript.checksum !== rust.checksum) {
    throw new Error(`Benchmark output mismatch: ${scenario.name}`)
  }
  return {
    scenario: scenario.name,
    iterations: scenario.iterations,
    inputBytes: Buffer.byteLength(scenario.text),
    javascriptMs: Number(javascript.elapsed.toFixed(3)),
    rustMs: Number(rust.elapsed.toFixed(3)),
    speedup: Number((javascript.elapsed / rust.elapsed).toFixed(2)),
  }
})

console.log(JSON.stringify({ backend: guardBackend, results }, null, 2))
