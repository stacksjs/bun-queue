#!/usr/bin/env bun

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

interface PackedFile { path: string }
interface PackReport { files?: PackedFile[] }

const pack = Bun.spawnSync([
  'npm',
  'pack',
  '--dry-run',
  '--json',
  '--workspace',
  'packages/bun-queue',
], {
  cwd: resolve(import.meta.dir, '..'),
  stdout: 'pipe',
  stderr: 'pipe',
})
if (!pack.success)
  throw new Error(`npm pack verification failed: ${pack.stderr.toString()}`)

const parsed = JSON.parse(pack.stdout.toString()) as PackReport[] | Record<string, PackReport>
const report = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
const packedFiles = new Set(report?.files?.map(file => file.path) || [])
if (!packedFiles.has('dist/index.js') || !packedFiles.has('dist/index.d.ts') || !packedFiles.has('dist/cli.js'))
  throw new Error('Publishable npm tarball is missing dist/index.js, dist/index.d.ts, or dist/cli.js')

const distIndex = resolve(import.meta.dir, '../packages/bun-queue/dist/index.js')
if (!existsSync(distIndex))
  throw new Error('Published dist/index.js does not exist')

const distCli = resolve(import.meta.dir, '../packages/bun-queue/dist/cli.js')
const cliCheck = Bun.spawnSync(['bun', distCli, 'version'], { stdout: 'pipe', stderr: 'pipe' })
if (!cliCheck.success || !cliCheck.stdout.toString().trim())
  throw new Error(`Published dist/cli.js failed version check: ${cliCheck.stderr.toString()}`)

const artifactUrl = new URL('../packages/bun-queue/dist/index.js', import.meta.url).href
const { Queue } = await import(artifactUrl)

// Always verify the bundled artifact with the in-memory driver
const memQueue = new Queue(`published-memory-${process.pid}`, { driver: 'memory', logLevel: 'silent' })
try {
  if (!await memQueue.ping()) throw new Error('Published memory queue could not ping')
  const job = await memQueue.add({ artifact: 'published-memory' })
  const stored = await memQueue.getJob(job.id)
  if (stored?.data?.artifact !== 'published-memory') throw new Error('Published memory queue could not round-trip a job')
  await memQueue.removeJob(job.id)
  if (await memQueue.getJob(job.id)) throw new Error('Published memory queue could not remove a job')
}
finally {
  await memQueue.empty()
  await memQueue.close()
}

// Verify live Redis round-trip when REDIS_URL is configured (e.g., CI)
if (process.env.REDIS_URL) {
  const queue = new Queue(`published-contract-${process.pid}`, {
    driver: 'redis',
    redis: { url: process.env.REDIS_URL },
  })
  try {
    if (!await queue.ping()) throw new Error('Published queue could not ping Redis')
    await queue.empty()
    const job = await queue.add({ artifact: 'published-dist' })
    const stored = await queue.getJob(job.id)
    if (stored?.data?.artifact !== 'published-dist') throw new Error('Published queue could not round-trip a job')
    await queue.removeJob(job.id)
    if (await queue.getJob(job.id)) throw new Error('Published queue could not remove a job')
  }
  finally {
    await queue.empty()
    await queue.close()
  }
}

// eslint-disable-next-line no-console
console.log(`Publishable npm artifact includes ${packedFiles.size} files and passed round-trip verification`)
