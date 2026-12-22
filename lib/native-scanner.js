import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
let nativeModule
let nativeLoadError

try {
  nativeModule = require(`../prebuilds/${process.platform}-${process.arch}/reasoning-guard.node`)
} catch (error) {
  nativeLoadError = error
}

export const nativeBackend = nativeModule ? 'rust' : 'javascript'

export function createNativeScanner(allowMarkdownCode, tagNames) {
  if (!nativeModule) return undefined
  try {
    return new nativeModule.NativeScanner(allowMarkdownCode, tagNames)
  } catch (error) {
    nativeLoadError = error
    return undefined
  }
}

export function getNativeLoadError() {
  return nativeLoadError
}
