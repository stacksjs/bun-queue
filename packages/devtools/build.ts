import { rmSync } from 'node:fs'
import dtsx from 'bun-plugin-dtsx'

rmSync('./dist', { recursive: true, force: true })

// The library: src/index.ts → dist/. The pages are not pre-rendered: the
// dashboard renders them from pages/ at runtime (`serveDashboard`), so the
// package ships pages/ and its components, partials, stores and functions.
const result = await Bun.build({
  entrypoints: ['./src/index.ts'],
  outdir: './dist',
  target: 'bun',
  format: 'esm',
  splitting: true,
  sourcemap: 'external',
  minify: false,
  // Dependencies install with the package; bundling them froze one resolution
  // of bun-plugin-stx and its stx/bunfig pair into dist, and failed the build
  // wherever the hoisted bunfig was older than the bundled stx expects.
  packages: 'external',
  plugins: [dtsx()],
})

if (!result.success) {
  for (const log of result.logs) {
    // eslint-disable-next-line no-console
    console.error(log)
  }
  throw new Error('Failed to build @stacksjs/bun-queue-dashboard')
}

// eslint-disable-next-line no-console
console.log('Build complete!')
