import { ReasoningTagScanner } from './tag-scanner.js'
import { ToolCall } from './tool-call.js'

export * from './tag-scanner.js'

const DEFAULT_WARNING = "你的模型{model}疑似遇到'thinking 状态溢出'已为你停止输出"
const ECHO_LENGTH = 96
const DELTAS = new Map([
  ['text-delta', 'text'],
  ['reasoning-delta', 'reasoning'],
  ['tool-call-delta', 'tool-call'],
])

// DSH has already converted wire events to typed chunks. Never spread stray
// provider-only reasoning fields into a visible delta, block or tool record.
function withoutReasoning(part) {
  if (!('reasoning_content' in part || 'reasoning' in part || 'reasoning_text' in part ||
        'reasoning_details' in part || 'reasoning_opaque' in part || 'thinking' in part)) return part
  const { reasoning_content, reasoning, reasoning_text, reasoning_details, reasoning_opaque, thinking, ...clean } = part
  return clean
}

function hiddenText(part) {
  if (typeof part.reasoning_content === 'string' && part.reasoning_content) return part.reasoning_content
  if (typeof part.reasoning === 'string' && part.reasoning) return part.reasoning
  if (typeof part.reasoning_text === 'string' && part.reasoning_text) return part.reasoning_text
  if (typeof part.thinking === 'string' && part.thinking) return part.thinking
}

// Only the non-leading 96 UTF-16 code units participate in echo comparison.
// Keep undefined (no input) distinct from '' (whitespace so far). Copy a
// bounded slice of a large string so the view cannot pin its parent buffer.
function echoPrefix(previous, text) {
  if (previous?.length === ECHO_LENGTH || !text) return previous
  const start = previous || ''
  const next = start ? text : text.trimStart()
  const slice = next.slice(0, ECHO_LENGTH - start.length)
  return start + (text.length > ECHO_LENGTH && slice.length > 0
    ? Buffer.from(slice, 'utf16le').toString('utf16le') : slice)
}

function completeLeak(text, options) {
  const scanner = new ReasoningTagScanner(options)
  return !!(scanner.push(text).violation || scanner.flush().violation)
}

// A spelling match such as "let me think" is not evidence. Only quarantine
// a verbatim prefix of the actual reasoning from this same model call.
function checkEcho(state, final) {
  const prefix = state.echo?.prefix
  if (prefix === undefined) {
    state.echo = undefined
    return
  }
  const visible = state.visiblePrefix ?? ''
  if (visible === prefix && prefix.length === ECHO_LENGTH) return 'leak'
  if (final || !prefix.startsWith(visible)) state.echo = undefined
}

function approved(state) {
  return state.echo ? 0 : state.scanned
}

export class StreamGuard {
  constructor(options = {}) {
    this.options = options
    this.model = String(options.model || '未知')
    this.warning = typeof options.warningTemplate === 'string' && options.warningTemplate
      ? options.warningTemplate : DEFAULT_WARNING
    this.blocks = new Map()
    this.queue = []
    this.ended = false
    this.failed = false
  }

  // Release only proven-safe prefixes, never merge deltas across indexes.
  // The first tool event holds subsequent events in order until settlement.
  _drain(commit = false) {
    const output = []
    let cursor = 0
    while (cursor < this.queue.length) {
      const entry = this.queue[cursor]
      const { chunk, state, end } = entry
      if (!commit && state?.call) break
      // A later text block may already be streaming before its predecessor
      // finishes. Keep its content until the concatenation is unambiguous.
      if (!commit && end !== undefined && state.previous &&
          (!state.previous.closed || state.previous.scanner.pending)) break
      if (end !== undefined && approved(state) < end) {
        if (chunk.type === 'text-delta') {
          const length = approved(state) - (end - chunk.text.length)
          if (length > 0) {
            output.push({ ...chunk, text: chunk.text.slice(0, length) })
            entry.chunk = { ...chunk, text: chunk.text.slice(length) }
          }
        }
        break
      }
      output.push(chunk)
      cursor++
    }
    if (cursor === this.queue.length) this.queue.length = 0
    else if (cursor) this.queue.splice(0, cursor)
    return output
  }

  _release() {
    this.ended = true
    this.queue.length = 0
    this.blocks.clear()
    this.lastText = this.lastReasoning = undefined
  }

  _stop(kind, prefix = []) {
    this.failed = true
    this._release()
    let code = 'REASONING_STREAM_BROKEN'
    let message = '模型 ' + this.model + ' 的输出分片状态不一致，已停止输出，后续工具调用不会执行。'
    if (kind === 'leak') {
      code = 'REASONING_STATE_LEAK'
      message = this.warning.replaceAll('{model}', () => this.model)
    } else if (kind === 'closed') {
      code = 'STREAM_CLOSED'
      message = '模型 ' + this.model + ' 的输出流未正常结束，已停止输出。'
    }
    return [...prefix, { type: 'finish', reason: { kind: 'error', failure: { code, message } } }]
  }

  _newBlock(type) {
    const state = { type, raw: '', closed: false }
    if (type === 'tool-call') {
      state.call = new ToolCall(this.options)
      if (this.options.detectReasoningEcho !== false) state.reasoning = this.lastReasoning
    }
    if (type === 'text') {
      state.scanner = new ReasoningTagScanner(this.options)
      state.scanned = 0
      state.previous = this.lastText
      this.lastText = state
    }
    return state
  }

  // Some adapters split one marker over two or more visible blocks. Check
  // just the unresolved suffix and the next prefix, without transferring
  // Markdown fences or escape state between independent blocks.
  _crossesBoundary(state, final) {
    const previous = state.previous
    state.bridge = undefined
    if (!previous) return false
    const tail = previous.bridge || previous.scanner.pending
    if (!tail?.startsWith('<')) return false
    const scanner = new ReasoningTagScanner({ ...this.options, allowMarkdownCode: false })
    const result = scanner.push(tail + state.raw)
    if (result.safe) return false
    if (result.violation) return true
    state.bridge = scanner.pending
    return final && !!scanner.flush().violation
  }

  _text(chunk, state, part, final) {
    if (typeof part.text !== 'string') return this._stop('broken')
    const endOnly = final && !state.hasDelta
    if (final && !endOnly && part.text !== state.raw) {
      return this._stop(completeLeak(part.text, this.options) ? 'leak' : 'broken')
    }
    if (!final || endOnly) {
      if (this.options.detectReasoningEcho !== false) {
        const hidden = hiddenText(part)
        if (hidden) {
          state.parallel ??= {}
          state.parallel.prefix = echoPrefix(state.parallel.prefix, hidden)
        }
        if (!state.raw) state.echo = state.parallel ?? this.lastReasoning
        if (state.echo) state.visiblePrefix = echoPrefix(state.visiblePrefix, part.text)
      }
      state.raw += part.text
      state.hasDelta = true
      if (checkEcho(state, final) || this._crossesBoundary(state, false)) return this._stop('leak')
      const result = state.scanner.push(part.text)
      state.scanned += result.safe.length
      if (result.violation) {
        if (endOnly) {
          const prefix = this.queue.length === 0 && approved(state)
            ? [{ type: 'text-delta', index: chunk.index, text: result.safe }] : []
          return this._stop('leak', prefix)
        }
        this.queue.push({ chunk, state, end: state.raw.length })
        return this._stop('leak', this._drain())
      }
    }
    if (final) {
      if (checkEcho(state, true)) return this._stop('leak')
      if (!state.scanner.pending.startsWith('<')) {
        const result = state.scanner.flush()
        if (result.violation) return this._stop('leak')
        state.scanned += result.safe.length
      }
    }
    // No previous unresolved suffix, echo, marker or tool can hold this delta.
    if (!this.queue.length && approved(state) >= state.raw.length &&
        (!state.previous || (state.previous.closed && !state.previous.scanner.pending))) return [chunk]
    this.queue.push({ chunk, state, end: state.raw.length })
    return this._drain()
  }

  _settle(chunk) {
    const kind = chunk?.reason?.kind
    if (chunk && (typeof kind !== 'string' || !kind)) return this._stop('broken')
    const failed = kind === 'error' || kind === 'aborted'
    const executable = !!chunk && !failed && kind !== 'max-tokens'
    const ids = new Set()
    // Recheck first-seen order as interleaved blocks may close out of order.
    for (const state of this.blocks.values()) {
      if (state.scanner && this._crossesBoundary(state, true)) return this._stop('leak')
    }
    for (const state of this.blocks.values()) {
      if (state.scanner) {
        if (checkEcho(state, true)) return this._stop('leak')
        const result = state.scanner.flush()
        state.scanned += result.safe.length
        if (result.violation) return this._stop('leak', this._drain())
      }
      if (state.call) {
        const prefix = state.reasoning?.prefix
        const error = state.call.check(executable, prefix?.length === ECHO_LENGTH ? prefix : undefined)
        if (error) return this._stop(error)
        if (executable && ids.has(state.call.id)) return this._stop('broken')
        ids.add(state.call.id)
      }
    }

    if (!chunk) return this._stop('closed', this._drain())
    if (failed) {
      const output = this._drain()
      const failure = chunk.reason.failure
      // Provider exceptions may include the complete rejected arguments.
      let reason = chunk.reason
      if (failure?.code === 'INVALID_TOOL_ARGUMENTS') {
        reason = { kind, failure: { code: failure.code, message: '模型返回的工具参数格式无效，已停止本轮调用。' } }
      } else if (typeof failure?.message === 'string' && completeLeak(failure.message, this.options)) {
        return this._stop('leak', output)
      }
      this._release()
      output.push({ type: 'finish', reason })
      return output
    }
    if (kind === 'tool-calls' && !ids.size) return this._stop('broken')
    const output = this._drain(true)
    this._release()
    output.push(chunk)
    return output
  }

  push(input) {
    if (this.ended) return []
    if (!input || typeof input !== 'object') return this._stop('broken')
    let chunk = withoutReasoning(input)
    if (chunk.type === 'finish') return this._settle(chunk)
    if (chunk.type === 'usage') {
      if (!this.queue.length) return [chunk]
      this.queue.push({ chunk })
      return this._drain()
    }
    const { index } = chunk
    const start = chunk.type === 'block-start'
    const final = chunk.type === 'block-end'
    const type = start ? chunk.blockType : final ? chunk.block?.type : DELTAS.get(chunk.type)
    if (!Number.isSafeInteger(index) || index < 0 || typeof type !== 'string' || !type ||
        (final && typeof chunk.block !== 'object')) {
      return this._stop('broken')
    }
    let state = this.blocks.get(index)
    if (state && (start || state.closed || state.type !== type)) return this._stop('broken')
    if (!state) {
      state = this._newBlock(type)
      this.blocks.set(index, state)
    }

    if (!start) {
      const part = final ? input.block : input
      if (final) {
        state.closed = true
        const block = withoutReasoning(part)
        if (block !== part) chunk = { ...chunk, block }
      }
      if (type === 'text') return this._text(chunk, state, part, final)
      if (type === 'reasoning') {
        if (typeof part.text !== 'string') return this._stop('broken')
        if (this.options.detectReasoningEcho !== false) {
          state.prefix = echoPrefix(final ? undefined : state.prefix, part.text)
          this.lastReasoning = state
        }
      }
      if (state.call) {
        const error = state.call.push(part, final)
        if (error) return this._stop(error)
        // Some bridges only attach the id to the first argument fragment.
        // The DSH stream recorder needs a string id on every delta.
        if (!final && (!chunk.id || ('name' in chunk && chunk.name === undefined))) {
          const { name, ...fields } = chunk
          chunk = { ...fields, id: state.call.id ?? '', ...(name === undefined ? {} : { name }) }
        }
      }
    }
    if (!this.queue.length && !state.call) return [chunk]
    this.queue.push({ chunk, state })
    return this._drain()
  }

  end() {
    return this.ended ? [] : this._settle()
  }
}

/** One guard per request. Breaking the loop closes the upstream iterator
 * before handing the terminal warning to a consumer that may stop reading. */
export async function* guardStream(source, options = {}) {
  const guard = new StreamGuard(options)
  let terminal
  try {
    for await (const chunk of source) {
      const output = guard.push(chunk)
      if (guard.ended) {
        terminal = output
        break
      }
      yield* output
    }
  } catch (error) {
    // A failing upstream return() must not replace a confirmed warning with
    // a provider exception (which can itself contain the rejected payload).
    if (!terminal || !guard.failed) throw error
  }
  yield* (terminal ?? guard.end())
}
