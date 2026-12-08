import { dts } from 'bun-plugin-dtsx'
import { rmSync } from 'node:fs'

// Library build only. The CLI (bin/cli.ts) is shipped as a compiled
// binary via the `compile` script or invoked directly via `bin`.
// All Redis Lua scripts are bundled directly inside src/commands/scripts.ts,
// so dist/ requires no external .lua runtime assets.
rmSync('./dist', { recursive: true, force: true })

const libResult = await Bun.build({
  entrypoints: ['src/index.ts'],
  outdir: './dist',
  target: 'bun',
  minify: true,
  packages: 'external',
  plugins: [dts({ build: { config: { root: 'src' } } })],
})

if (!libResult.success) {
  for (const log of libResult.logs) {
    // eslint-disable-next-line no-console
    console.error(log)
  }
  throw new Error('Failed to build @stacksjs/bun-queue library')
}

const cliResult = await Bun.build({
  entrypoints: ['bin/cli.ts'],
  outdir: './dist',
  target: 'bun',
  minify: true,
  packages: 'external',
})

if (!cliResult.success) {
  for (const log of cliResult.logs) {
    // eslint-disable-next-line no-console
    console.error(log)
  }
  throw new Error('Failed to build @stacksjs/bun-queue CLI')
}
