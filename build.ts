import { resolve } from 'node:path'

// Delegate to the canonical package build script to avoid duplicating build config.
const proc = Bun.spawnSync(['bun', '--bun', 'build.ts'], {
  cwd: resolve(import.meta.dir, 'packages/bun-queue'),
  stdout: 'inherit',
  stderr: 'inherit',
})

if (!proc.success) {
  throw new Error('Failed to build packages/bun-queue')
}
