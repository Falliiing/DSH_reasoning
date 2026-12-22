import { createNativeScanner, getNativeLoadError, nativeBackend } from './native-scanner.js'

const DEFAULT_TAG_NAMES = ['think', 'thinking', 'reasoning', 'reasoning_content']

function cleanTagNames(tagNames) {
  if (!Array.isArray(tagNames)) return DEFAULT_TAG_NAMES
  const names = [...new Set(tagNames
    .filter(name => typeof name === 'string' && /^[a-z][a-z0-9_-]*$/i.test(name))
    .map(name => name.toLowerCase()))]
  return names.length > 0 ? names.sort((a, b) => b.length - a.length) : DEFAULT_TAG_NAMES
}

function runLength(source, index, char) {
  let end = index
  while (end < source.length && source[end] === char) end += 1
  return end - index
}

function skipWhitespace(source, index) {
  while (index < source.length && /\s/.test(source[index])) index += 1
  return index
}

// Both matchers return an exclusive end offset, HOLD, or NONE. Keep their
// rules in sync with native/src/scanner.rs. Only actual tag prefixes can wait.
const HOLD = 0
const NONE = -1

function matchTag(source, index, names, final) {
  let start = skipWhitespace(source, index + 1)
  if (source[start] === '/') start = skipWhitespace(source, start + 1)
  let end = start
  while (end < source.length && /[a-z0-9_-]/i.test(source[end])) end += 1
  const token = source.slice(start, end).toLowerCase()
  if (!final && end === source.length && names.some(name => name.startsWith(token))) return HOLD
  if (!names.includes(token)) return NONE
  const close = skipWhitespace(source, end)
  // A line break after a complete name can introduce a draft with a missing ">".
  if (/[\r\n]/.test(source.slice(end, close))) return end
  if (source[close] === '>') return close + 1
  if (close === source.length) return final ? close : HOLD
  return NONE
}

// A stray backtick must not exempt a draft. Only wait for a closing delimiter
// when a marker actually appears inside a possible single-line code span.
function inlineClose(source, index, ticks, final) {
  while (index < source.length) {
    const char = source[index]
    if (char === '\r' || char === '\n') return NONE
    if (char !== '`') {
      index += 1
      continue
    }
    const count = runLength(source, index, char)
    index += count
    if (!final && index === source.length) return HOLD
    if (count === ticks) return index
  }
  return final ? NONE : HOLD
}

/** Streaming, Markdown-aware detector for raw reasoning tags in visible text. */
export class JavaScriptReasoningTagScanner {
  constructor({ allowMarkdownCode = true, tagNames } = {}) {
    this.allowMarkdownCode = allowMarkdownCode
    this.tagNames = cleanTagNames(tagNames)
    this.pending = ''
    this.fence = undefined
    this.indent = 0 // 0..3 at the start of a possible fence, 4 elsewhere.
    this.inlineTicks = 0
    this.failed = false
  }

  push(text) {
    return this._process(this.pending + text, false)
  }

  flush() {
    return this._process(this.pending, true)
  }

  _process(source, final) {
    this.pending = ''
    if (this.failed || source.length === 0) return { safe: '' }

    let index = 0
    const hold = () => {
      this.pending = source.slice(index)
      return { safe: source.slice(0, index) }
    }

    while (index < source.length) {
      const char = source[index]
      if (this.allowMarkdownCode) {
        if (char === '\r' || char === '\n') {
          if (this.fence?.closing) this.fence = undefined
          if (this.fence) this.fence.opening = false
          this.indent = 0
          this.inlineTicks = 0
          index += 1
          continue
        }
        if (this.indent < 4 && char === ' ') {
          this.indent += 1
          index += 1
          continue
        }
        if (this.fence) {
          if (this.fence.opening && char === '`' && this.fence.char === '`') {
            // A backtick info string cannot contain backticks.
            const count = runLength(source, index, char)
            if (!final && index + count === source.length) return hold()
            this.fence = undefined
            index += count
          } else if (this.indent < 4 && char === this.fence.char) {
            const count = runLength(source, index, char)
            if (!final && index + count === source.length) return hold()
            this.fence.closing = count >= this.fence.length
            index += count
          } else {
            if (char !== ' ' && char !== '\t') this.fence.closing = false
            index += 1
          }
          this.indent = 4
          continue
        }

        if (char === '`' || (char === '~' && this.indent < 4)) {
          const count = runLength(source, index, char)
          if (!final && index + count === source.length) return hold()
          if (this.inlineTicks) {
            if (count === this.inlineTicks) this.inlineTicks = 0
          } else if (count >= 3 && this.indent < 4) {
            this.fence = { char, length: count, opening: true, closing: false }
          } else if (char === '`') {
            this.inlineTicks = count
          }
          this.indent = 4
          index += count
          continue
        }

        if (!this.inlineTicks && char === '\\') {
          if (!final && index + 1 === source.length) return hold()
          this.indent = 4
          index += /[\\<`~]/.test(source[index + 1]) ? 2 : 1
          continue
        }
        this.indent = 4
      }

      if (char === '<') {
        const end = matchTag(source, index, this.tagNames, final)
        if (end === HOLD) return hold()
        if (end !== NONE) {
          if (this.inlineTicks) {
            const close = inlineClose(source, index, this.inlineTicks, final)
            if (close === HOLD) return hold()
            if (close !== NONE) {
              this.inlineTicks = 0
              index = close
              continue
            }
          }
          this.failed = true
          return { safe: source.slice(0, index), violation: source.slice(index, end) }
        }
      }
      index += 1
    }
    return { safe: source }
  }
}

export const guardBackend = nativeBackend
export { getNativeLoadError }

/** Native Rust scanner with a behavior-identical JavaScript fallback. */
export class ReasoningTagScanner {
  constructor({ allowMarkdownCode = true, tagNames, forceBackend } = {}) {
    this.allowMarkdownCode = allowMarkdownCode
    this.tagNames = cleanTagNames(tagNames)
    this.pending = ''
    this.failed = false
    this.native = forceBackend === 'javascript'
      ? undefined
      : createNativeScanner(allowMarkdownCode, this.tagNames)
    this.backend = this.native ? 'rust' : 'javascript'
    this.fallback = this.native
      ? undefined
      : new JavaScriptReasoningTagScanner({ allowMarkdownCode, tagNames })
  }

  _nativeResult(result) {
    this.pending = result.pending
    const output = { safe: result.safe }
    if (result.violation != null) {
      this.failed = true
      output.violation = result.violation
    }
    return output
  }

  push(text) {
    if (this.failed) return { safe: '' }
    if (this.native) return this._nativeResult(this.native.push(text))
    const result = this.fallback.push(text)
    this.pending = this.fallback.pending
    this.failed = this.fallback.failed
    return result
  }

  flush() {
    if (this.pending.length === 0) return { safe: '' }
    if (this.native) return this._nativeResult(this.native.flush())
    const result = this.fallback.flush()
    this.pending = this.fallback.pending
    this.failed = this.fallback.failed
    return result
  }
}
