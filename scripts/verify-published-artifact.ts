#!/usr/bin/env bun

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

interface PackedFile { path: string }
interface PackReport { files?: PackedFile[] }

const repoRoot = resolve(import.meta.dir, '..')

function inspectTarball(workspacePath: string): Set<string> {
  const pack = Bun.spawnSync([
    'npm',
    'pack',
    '--dry-run',
    '--json',
    '--workspace',
    workspacePath,
  ], {
    cwd: repoRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (!pack.success) {
    throw new Error(`npm pack verification failed for ${workspacePath}: ${pack.stderr.toString()}`)
  }

  const parsed = JSON.parse(pack.stdout.toString()) as PackReport[] | Record<string, PackReport>
  const report = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  return new Set(report?.files?.map(file => file.path) || [])
}

// 1. Verify @stacksjs/bun-queue publishable tarball
const queueFiles = inspectTarball('packages/bun-queue')
for (const required of ['LICENSE.md', 'README.md', 'dist/index.js', 'dist/index.d.ts', 'dist/cli.js']) {
  if (!queueFiles.has(required)) {
    throw new Error(`@stacksjs/bun-queue tarball is missing ${required}`)
  }
}

const distIndex = resolve(repoRoot, 'packages/bun-queue/dist/index.js')
if (!existsSync(distIndex)) {
  throw new Error('Published packages/bun-queue/dist/index.js does not exist')
}

const distCli = resolve(repoRoot, 'packages/bun-queue/dist/cli.js')
const cliCheck = Bun.spawnSync(['bun', distCli, 'version'], { stdout: 'pipe', stderr: 'pipe' })
if (!cliCheck.success || !cliCheck.stdout.toString().trim()) {
  throw new Error(`Published dist/cli.js failed version check: ${cliCheck.stderr.toString()}`)
}

const artifactUrl = new URL('../packages/bun-queue/dist/index.js', import.meta.url).href
const { Queue } = await import(artifactUrl)

// 2. Verify built artifact with the in-memory driver
const memQueue = new Queue(`published-memory-${process.pid}`, { driver: 'memory', logLevel: 'silent', stalledJobCheckInterval: 0 })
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

// 3. Verify built artifact with on-disk SQLite persistence across reopen
const tempDir = mkdtempSync(join(tmpdir(), 'bun-queue-verify-'))
try {
  const dbPath = join(tempDir, 'verify.sqlite')
  const dbQueue1 = new Queue('published-sqlite', { driver: 'database', database: { path: dbPath }, logLevel: 'silent', stalledJobCheckInterval: 0 })
  const added = await dbQueue1.add({ persisted: true }, { jobId: 'sqlite-persist-1' })
  await dbQueue1.close()

  const dbQueue2 = new Queue('published-sqlite', { driver: 'database', database: { path: dbPath }, logLevel: 'silent', stalledJobCheckInterval: 0 })
  try {
    const reloaded = await dbQueue2.getJob(added.id)
    if (reloaded?.data?.persisted !== true) throw new Error('Published SQLite queue failed reopen persistence check')
  }
  finally {
    await dbQueue2.close()
  }
}
finally {
  rmSync(tempDir, { recursive: true, force: true })
}

// 4. Verify live Redis/Valkey/Dragonfly round-trip & worker Lua execution when REDIS_URL is configured (e.g., CI)
if (process.env.REDIS_URL) {
  const queue = new Queue(`published-contract-${process.pid}`, {
    driver: 'redis',
    redis: { url: process.env.REDIS_URL },
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
  })
  try {
    if (!await queue.ping()) throw new Error('Published queue could not ping Redis')
    await queue.empty()
    const job = await queue.add({ artifact: 'published-dist' })
    const stored = await queue.getJob(job.id)
    if (stored?.data?.artifact !== 'published-dist') throw new Error('Published queue could not round-trip a job')
    await queue.removeJob(job.id)
    if (await queue.getJob(job.id)) throw new Error('Published queue could not remove a job')

    // Exercise atomic Lua scripts end-to-end (startJob, heartbeat, completeJob) via a real worker
    const execJob = await queue.add({ value: 21 }, { attempts: 2 })
    queue.process(1, async (j: any) => j.data.value * 2)
    const result = await execJob.waitUntilFinished(5000)
    if (result !== 42) {
      throw new Error(`Published queue live worker returned unexpected result: ${String(result)}`)
    }
  }
  finally {
    await queue.empty()
    await queue.close()
  }
}

// 5. Verify @stacksjs/bun-queue-dashboard publishable tarball & compiled CLI
const devtoolsDistCli = resolve(repoRoot, 'packages/devtools/dist/cli.js')
if (!existsSync(devtoolsDistCli)) {
  throw new Error('Published packages/devtools/dist/cli.js does not exist (run `bun run build` first)')
}
const devtoolsFiles = inspectTarball('packages/devtools')
for (const required of ['LICENSE.md', 'README.md', 'dist/index.js', 'dist/index.d.ts', 'dist/cli.js']) {
  if (!devtoolsFiles.has(required)) {
    throw new Error(`@stacksjs/bun-queue-dashboard tarball is missing ${required}`)
  }
}
const dashCliCheck = Bun.spawnSync(['bun', devtoolsDistCli, '--help'], { stdout: 'pipe', stderr: 'pipe' })
if (!dashCliCheck.success || !dashCliCheck.stdout.toString().includes('bun-queue dashboard')) {
  throw new Error(`Published devtools dist/cli.js failed --help check: ${dashCliCheck.stderr.toString()}`)
}

// 6. Open every dashboard page of the built package, started outside the repository
const pageFiles = [...devtoolsFiles].filter(file => file.startsWith('dist/pages/'))
if (pageFiles.length === 0) throw new Error('@stacksjs/bun-queue-dashboard tarball contains no pages')
const dashboardDir = mkdtempSync(join(tmpdir(), 'bun-queue-dashboard-'))
const dashboard = Bun.spawn(['bun', devtoolsDistCli, '--port', '0', '--redis', '127.0.0.1:1', '--queues', 'verify'], {
  cwd: dashboardDir,
  stdout: 'pipe',
  stderr: 'inherit',
})
try {
  let output = ''
  let address: string | undefined
  for await (const chunk of dashboard.stdout.pipeThrough(new TextDecoderStream())) {
    output += chunk
    address = output.match(/listening at (http:\S+)/)?.[1]
    if (address) break
  }
  if (!address) throw new Error(`Published dashboard did not start: ${output}`)
  for (const file of pageFiles) {
    const path = file.slice('dist/pages'.length, -'.html'.length).replace('[id]', 'some-id').replace(/^\/index$/, '/')
    const response = await fetch(address + path)
    const html = await response.text()
    if (!response.ok || !html.includes('</html>')) throw new Error(`Published dashboard page ${path} returned ${response.status}`)
  }
}
finally {
  dashboard.kill()
  rmSync(dashboardDir, { recursive: true, force: true })
}

// eslint-disable-next-line no-console
console.log(`Publishable npm artifacts passed round-trip verification (@stacksjs/bun-queue: ${queueFiles.size} files, @stacksjs/bun-queue-dashboard: ${devtoolsFiles.size} files)`)
