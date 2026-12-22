import { isDeepStrictEqual } from 'node:util'
import { ReasoningTagScanner } from './tag-scanner.js'

// JSON strings may legitimately contain tag examples (file writes, searches,
// patches). Only structural text outside strings belongs to the wire protocol.
class ArgumentScanner {
  constructor(options) {
    this.scanner = new ReasoningTagScanner({ ...options, allowMarkdownCode: false })
    this.quoted = false
    this.escaped = false
  }

  push(text) {
    let start = 0
    for (let i = 0; i < text.length; i++) {
      const char = text[i]
      if (this.quoted) {
        if (this.escaped) this.escaped = false
        else if (char === '\\') this.escaped = true
        else if (char === '"') {
          this.quoted = false
          start = i + 1
        }
      } else if (char === '"') {
        // Include the opening quote to break any pending marker prefix.
        if (this.scanner.push(text.slice(start, i + 1)).violation) return true
        this.quoted = true
      }
    }
    return !this.quoted && !!this.scanner.push(text.slice(start)).violation
  }

  finish() {
    return !!this.scanner.flush().violation
  }
}

function parseObject(source) {
  try {
    const value = JSON.parse(source)
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // Never include the provider's raw JSON or the parser error in a warning.
  }
}

// Compare JSON values after decoding escapes. A literal tag in a file-write
// argument is fine, a long duplicate of this call's hidden channel is not.
function containsEcho(args, reference) {
  const stack = [args]
  while (stack.length) {
    const item = stack.pop()
    if (typeof item === 'string' && item.trimStart().startsWith(reference)) return true
    if (item && typeof item === 'object') {
      for (const child of Object.values(item)) stack.push(child)
    }
  }
  return false
}

export class ToolCall {
  constructor(options) {
    this.options = options
    this.guard = new ArgumentScanner(options)
    this.raw = ''
  }

  push(part, final) {
    const args = final ? part.arguments : part.argumentsDelta
    if (typeof args !== 'string') return 'broken'
    for (const key of ['id', 'name']) {
      const value = part[key]
      // pi-ai can send an empty provisional id/name while building the call.
      if (!final && (value === undefined || value === '')) continue
      if (typeof value !== 'string' || !value.trim()) return 'broken'
      if (value.includes('<')) {
        const scanner = new ReasoningTagScanner({ ...this.options, allowMarkdownCode: false })
        if (scanner.push(value).violation || scanner.flush().violation) return 'leak'
      }
      if (this[key] && this[key] !== value) return 'broken'
      this[key] = value
    }

    if (!final) {
      this.raw += args
      if (this.guard.push(args)) return 'leak'
    } else {
      this.final = args
      if (this.guard.finish()) return 'leak'
      if (args !== this.raw) {
        const scanner = new ArgumentScanner(this.options)
        if (scanner.push(args) || scanner.finish()) return 'leak'
      }
    }
  }

  check(executable, reference) {
    if (this.guard.finish()) return 'leak'
    // Harness prunes incomplete calls and their replay entries at max-tokens.
    if (!executable) return
    if (!this.id || !this.name) return 'broken'
    const args = parseObject(this.final ?? this.raw)
    if (!args) return 'broken'
    if (reference && containsEcho(args, reference)) return 'leak'
    // DeepSeek may send only an empty start delta. pi-ai re-serializes JSON.
    if (this.final !== undefined && this.raw.trim() && this.raw !== this.final &&
        !isDeepStrictEqual(parseObject(this.raw), args)) return 'broken'
  }
}
