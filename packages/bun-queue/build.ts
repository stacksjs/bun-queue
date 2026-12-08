import { rmSync } from 'node:fs'
import { dts } from 'bun-plugin-dtsx'

// All Redis Lua scripts are bundled directly inside src/commands/scripts.ts,
// so dist/ requires no external .lua runtime assets.
// Building src/index.ts and bin/cli.ts together with splitting: true lets
// dist/cli.js share chunks with dist/index.js instead of duplicating the bundle.
rmSync('./dist', { recursive: true, force: true })

const result = await Bun.build({
  entrypoints: ['src/index.ts', 'bin/cli.ts'],
  outdir: './dist',
  target: 'bun',
  format: 'esm',
  splitting: true,
  sourcemap: 'external',
  minify: true,
  packages: 'external',
  naming: {
    entry: '[name].[ext]',
    chunk: 'chunks/[name]-[hash].[ext]',
  },
  plugins: [dts({ build: { config: { root: 'src', outdir: 'dist' } } })],
})

if (!result.success) {
  for (const log of result.logs) {
    // eslint-disable-next-line no-console
    console.error(log)
  }
  throw new Error('Failed to build @stacksjs/bun-queue')
}
