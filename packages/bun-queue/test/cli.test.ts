import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseFailedJobProvider, Queue } from '../src'
import { claimJobs } from '../src/job-execution'
import { waitFor } from './backends'

// Starting a CLI takes a while on a busy machine
setDefaultTimeout(30_000)

const CLI_PATH = resolve(import.meta.dir, '../bin/cli.ts')
const tempDirs: string[] = []

function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bun-queue-cli-test-'))
  tempDirs.push(dir)
  return join(dir, 'queue.sqlite')
}

async function runCli(args: string[], timeoutMs = 25_000): Promise<{ exitCode: number, stdout: string, stderr: string }> {
  const proc = Bun.spawn(['bun', CLI_PATH, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const timer = setTimeout(() => {
    try {
      proc.kill('SIGKILL')
    }
    catch {
      // already exited
    }
  }, timeoutMs)

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { exitCode, stdout, stderr }
  }
  finally {
    clearTimeout(timer)
    try {
      proc.kill('SIGKILL')
    }
    catch {
      // already exited
    }
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('CLI end-to-end subprocess tests (SQLite database driver)', () => {
  it('work recovers stalled jobs and returns unfinished ones when it is stopped', async () => {
    const dbPath = makeTempDb()
    const cwd = dirname(dbPath)
    const started = join(cwd, 'started')
    await Bun.write(join(cwd, 'queue.config.ts'), 'export default { stalledJobCheckInterval: 50, stalledThreshold: 300 }')
    await Bun.write(join(cwd, 'jobs.ts'), `
      import { registerHandler } from '${resolve(import.meta.dir, '../src/index.ts')}'
      registerHandler('hang', async () => {
        await Bun.write('${started}', 'yes')
        await new Promise(() => {})
      })
    `)
    const queue = new Queue('stalled', { driver: 'database', database: { path: dbPath }, logLevel: 'silent', stalledJobCheckInterval: 0 })
    const job = await queue.add({ type: 'handler', handlerName: 'hang' }, { attempts: 1 })
    // Claimed by a worker that died long ago
    await claimJobs(queue, 1)
    expect(await job.getState()).toBe('active')

    const worker = Bun.spawn([
      'bun',
      CLI_PATH,
      'work',
      'stalled',
      '--driver',
      'database',
      '--db',
      dbPath,
      '--jobs',
      'jobs.ts',
      '--shutdown-timeout',
      '50',
    ], { cwd, stdout: 'ignore', stderr: 'inherit' })
    try {
      await waitFor(() => existsSync(started), 10_000)
      worker.kill('SIGTERM')
      expect(await worker.exited).toBe(0)
      expect(await job.getState()).toBe('waiting')
      // The stall counts as an attempt, the shutdown does not
      expect((await queue.getJob(job.id))!.attemptsMade).toBe(1)
    }
    finally {
      worker.kill('SIGKILL')
      await queue.close()
    }
  })

  it('runs version and ping and exits cleanly without hanging', async () => {
    const dbPath = makeTempDb()

    const ver = await runCli(['version'])
    expect(ver.exitCode).toBe(0)
    expect(ver.stdout).toMatch(/\d+\.\d+\.\d+/)

    const ping = await runCli(['ping', '--driver', 'database', '--db', dbPath])
    expect(ping.exitCode).toBe(0)
    expect(JSON.parse(ping.stdout).ok).toBe(true)
  })

  it('supports status, pause, resume, jobs, inspect, metrics --prometheus, and empty', async () => {
    const dbPath = makeTempDb()

    const q = new Queue('emails', {
      driver: 'database',
      database: { path: dbPath },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: true, collectInterval: 60_000 },
    })
    const job = await q.add({ to: 'cli@example.com' }, { jobId: 'cli-job-1' })
    await q.close()

    const status = await runCli(['status', 'emails', '--prefix', 'queue', '--driver', 'database', '--db', dbPath])
    expect(status.exitCode).toBe(0)
    const statusJson = JSON.parse(status.stdout)
    expect(statusJson.queue).toBe('emails')
    expect(statusJson.counts.waiting).toBe(1)

    const pause = await runCli(['pause', 'emails', '--prefix', 'queue', '--driver', 'database', '--db', dbPath])
    expect(pause.exitCode).toBe(0)
    expect(pause.stdout.toLowerCase()).toContain('paused')

    const resume = await runCli(['resume', 'emails', '--prefix', 'queue', '--driver', 'database', '--db', dbPath])
    expect(resume.exitCode).toBe(0)
    expect(resume.stdout.toLowerCase()).toContain('resumed')

    const jobsList = await runCli(['jobs', 'emails', '--prefix', 'queue', '--status', 'waiting', '--driver', 'database', '--db', dbPath])
    expect(jobsList.exitCode).toBe(0)
    expect(jobsList.stdout).toContain(job.id)

    const inspect = await runCli(['inspect', 'emails', job.id, '--prefix', 'queue', '--driver', 'database', '--db', dbPath])
    expect(inspect.exitCode).toBe(0)
    expect(inspect.stdout).toContain('cli@example.com')

    const metrics = await runCli(['metrics', 'emails', '--prefix', 'queue', '--prometheus', '--driver', 'database', '--db', dbPath])
    expect(metrics.exitCode).toBe(0)
    expect(metrics.stdout).toContain('bun_queue_')

    const empty = await runCli(['empty', 'emails', '--prefix', 'queue', '--driver', 'database', '--db', dbPath])
    expect(empty.exitCode).toBe(0)

    const afterEmpty = await runCli(['status', 'emails', '--prefix', 'queue', '--driver', 'database', '--db', dbPath])
    expect(afterEmpty.exitCode).toBe(0)
    expect(JSON.parse(afterEmpty.stdout).counts.waiting).toBe(0)
  })

  it('supports failed, forget, flush, dlq, and cron subcommands', async () => {
    const dbPath = makeTempDb()

    // Seed failed job in SQLite failed jobs table
    const provider = new DatabaseFailedJobProvider('failed_jobs', { path: dbPath })
    const failedId = await provider.log('database', 'emails', JSON.stringify({ name: 'MailJob', data: { to: 'x@y.com' } }), new Error('SMTP down'))
    await provider.close()

    const failedList = await runCli(['failed', '--driver', 'database', '--db', dbPath])
    expect(failedList.exitCode).toBe(0)
    expect(failedList.stdout).toContain(failedId)

    const forgetRes = await runCli(['forget', failedId, '--driver', 'database', '--db', dbPath])
    expect(forgetRes.exitCode).toBe(0)

    const invalidHours = await runCli(['flush', '--driver', 'database', '--db', dbPath, '--hours', 'not-a-number'])
    expect(invalidHours.exitCode).toBe(1)

    const dlqRes = await runCli(['dlq', 'list', 'emails', '--driver', 'database', '--db', dbPath])
    expect(dlqRes.exitCode).toBe(0)

    const cronRes = await runCli(['cron', 'list', 'emails', '--driver', 'database', '--db', dbPath])
    expect(cronRes.exitCode).toBe(0)
  })
})
