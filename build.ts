import { dts } from 'bun-plugin-dtsx'
import { rmSync } from 'node:fs'

const packageOutput = 'packages/bun-queue/dist'
rmSync(packageOutput, { recursive: true, force: true })

const result = await Bun.build({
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

if (!result.success) {
  for (const log of result.logs) {
    // eslint-disable-next-line no-console
    console.error(log)
  }
  throw new Error('Failed to build packages/bun-queue')
}
