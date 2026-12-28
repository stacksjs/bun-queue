import { rmSync } from 'node:fs'
import dtsx from 'bun-plugin-dtsx'
import { buildPages } from './src/pages'

rmSync('./dist', { recursive: true, force: true })

// Build both the programmatic dashboard library (dist/index.js) and the compiled
// CLI entrypoint (dist/cli.js) with code splitting and external sourcemaps.
const result = await Bun.build({
  entrypoints: ['./src/index.ts', './src/cli.ts'],
  outdir: './dist',
  target: 'bun',
  format: 'esm',
  splitting: true,
  sourcemap: 'external',
  minify: false,
  packages: 'external',
  // Development resolves the core package to its source; the published build must import it
  tsconfig: './tsconfig.build.json',
  naming: {
    entry: '[name].[ext]',
    chunk: 'chunks/[name]-[hash].[ext]',
  },
  plugins: [dtsx({ root: './src', outdir: './dist' })],
})

if (!result.success) {
  for (const log of result.logs) {
    // eslint-disable-next-line no-console
    console.error(log)
  }
  throw new Error('Failed to build @stacksjs/bun-queue-dashboard')
}

// Pre-render the pages, so that the published package needs neither stx nor their sources
await buildPages()

// Keep config/ clean if dtsx emits declarations for imported ../config/stx
rmSync('./config/stx.d.ts', { force: true })

// eslint-disable-next-line no-console
console.log('Build complete!')
