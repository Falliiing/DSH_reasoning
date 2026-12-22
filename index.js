import { guardStream } from './lib/reasoning-guard.js'

export const name = 'reasoning-leak-guard'
export const inject = ['llm']

export function apply(ctx, config = {}) {
  if (config.enabled === false) return

  // Do not let an agent's "always retry" policy restart a turn we just stopped.
  ctx.on('agent/request-error', async ({ failure }, next) => {
    if (failure?.code === 'REASONING_STATE_LEAK' || failure?.code === 'REASONING_STREAM_BROKEN') return
    return next()
  }, { prepend: true })

  ctx.on('llm/stream', async function* (options, next) {
    yield* guardStream(next(), {
      model: options.model,
      allowMarkdownCode: config.allowMarkdownCode !== false,
      detectReasoningEcho: config.detectReasoningEcho !== false,
      warningTemplate: config.warningTemplate,
      tagNames: config.tagNames,
    })
  }, { prepend: true })
}
