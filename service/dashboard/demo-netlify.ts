import { createDemoHandler } from './demo.ts'

// Replaced with literal strings by build-demo.ts; no filesystem or Bun at runtime.
declare const __DEMO_CSS__: string
declare const __DEMO_JAVASCRIPT__: string

export default createDemoHandler({ css: __DEMO_CSS__, javascript: __DEMO_JAVASCRIPT__ })
