import { dts } from 'bun-plugin-dtsx'
import { rmSync } from 'node:fs'

const packageOutput = 'packages/bun-queue/dist'
rmSync(packageOutput, { recursive: true, force: true })

const libResult = await Bun.build({
  entrypoints: ['packages/bun-queue/src/index.ts'],
  outdir: packageOutput,
  target: 'bun',
  minify: true,
  packages: 'external',
  plugins: [dts({
    build: {
      config: {
        root: 'packages/bun-queue/src',
      },
    },
  })],
})

if (!libResult.success) {
  for (const log of libResult.logs) {
    // eslint-disable-next-line no-console
    console.error(log)
  }
  throw new Error('Failed to build packages/bun-queue library')
}

const cliResult = await Bun.build({
  entrypoints: ['packages/bun-queue/bin/cli.ts'],
  outdir: packageOutput,
  target: 'bun',
  minify: true,
  packages: 'external',
})

if (!cliResult.success) {
  for (const log of cliResult.logs) {
    // eslint-disable-next-line no-console
    console.error(log)
  }
  throw new Error('Failed to build packages/bun-queue CLI')
}
