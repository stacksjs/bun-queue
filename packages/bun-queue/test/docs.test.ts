import { describe, expect, it } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as api from '../src'

const root = resolve(import.meta.dir, '../../..')
const pages = ['docs/**/*.md', 'README.md', 'packages/*/README.md']
  .flatMap(pattern => [...new Glob(pattern).scanSync(root)])
  .toSorted()

/** What the variables in the examples are, unless they are created with `new`. */
const VARIABLES: Record<string, keyof typeof api> = {
  queue: 'Queue',
  job: 'Job',
  dlq: 'DeadLetterQueue',
  scheduler: 'CronScheduler',
  lock: 'DistributedLock',
  limiter: 'RateLimiter',
  metrics: 'Metrics',
  manager: 'QueueManager',
}

function codeBlocks(page: string): string[] {
  return Array.from(readFileSync(join(root, page), 'utf8').matchAll(/```(?:ts|typescript)\n([\s\S]*?)```/g), match => match[1])
}

/** Methods, getters and fields of a class, whose fields only exist in its source. */
function has(name: keyof typeof api, member: string): boolean {
  const target = api[name] as { prototype?: object }
  return Boolean(target.prototype && member in target.prototype)
}

describe('documentation', () => {
  it('only calls methods that exist', () => {
    expect(pages).toContain('docs/api-reference.md')
    const wrong: string[] = []
    for (const page of pages) {
      const types = new Map<string, keyof typeof api>()
      for (const code of codeBlocks(page)) {
        const inBlock = new Map(types)
        for (const [, variable, name] of code.matchAll(/(?:const|using) (\w+) = new (\w+)[<(]/g)) {
          if (name in api) types.set(variable, name as keyof typeof api)
          inBlock.set(variable, name as keyof typeof api)
        }
        // A job class of the reader has the methods of JobBase and its own
        const isJobClass = /extends JobBase|dispatch/.test(code)
        for (const [, variable, member] of code.matchAll(/(?<![\w.])(\w+)\??\.(\w+)(?:<[^(]*>)?\(/g)) {
          const name = inBlock.get(variable) ?? VARIABLES[variable]
          if (!name || !(name in api) || has(name, member)) continue
          if (variable === 'job' && (isJobClass || has('JobBase', member))) continue
          wrong.push(`${page}: ${variable}.${member}() is not a method of ${name}`)
        }
      }
    }
    expect([...new Set(wrong)]).toEqual([])
  })

  it('only imports what exists', () => {
    // Types are gone at run time
    const types = new Set(Array.from(readFileSync(join(root, 'packages/bun-queue/src/index.ts'), 'utf8').matchAll(/\btype (\w+)|(\w+),?\s*$/gm), match => match[1] ?? match[2]))
    const wrong: string[] = []
    for (const page of pages) {
      for (const code of codeBlocks(page)) {
        for (const [, names] of code.matchAll(/import (?:type )?\{([^}]*)\} from '@stacksjs\/bun-queue'/g)) {
          for (const entry of names.split(',')) {
            const name = entry.trim().replace(/^type /, '').split(' as ')[0]
            if (name && !(name in api) && !types.has(name)) wrong.push(`${page}: ${name}`)
          }
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it('names every event', () => {
    const reference = readFileSync(join(root, 'docs/api-reference.md'), 'utf8')
    const types = readFileSync(join(root, 'packages/bun-queue/src/types.ts'), 'utf8')
    const events = Array.from(types.match(/interface QueueEvents \{([\s\S]*?)\n\}/)![1].matchAll(/^ {2}(\w+):/gm), match => match[1])
    expect(events).toContain('jobAdded')
    expect(events.filter(event => !reference.includes(`'${event}'`))).toEqual([])
  })

  it('describes every command and option of the CLI', () => {
    const page = readFileSync(join(root, 'docs/cli.md'), 'utf8')
    const cli = readFileSync(join(root, 'packages/bun-queue/bin/cli.ts'), 'utf8')
    const commands = Array.from(cli.matchAll(/\.command\('(\w+)/g), match => `bun-queue ${match[1]}`)
    const options = Array.from(cli.matchAll(/\.option\('(--[\w-]+)/g), match => match[1])
    expect(commands).toContain('bun-queue work')
    expect([...commands, ...options].filter(name => !page.includes(name))).toEqual([])
  })

  it('has examples without syntax errors', () => {
    const wrong: string[] = []
    for (const page of pages) {
      for (const code of codeBlocks(page)) {
        // Lists of signatures are not code
        if (/^(?:await )?\w+\.\w+(?:<\w+>)?\(.*\): \w/m.test(code) || /^abstract /m.test(code)) continue
        try {
          new Bun.Transpiler({ loader: 'ts' }).transformSync(`async () => {\n${code.replace(/^import [\s\S]*?from .*$/gm, '').replace(/^export default /gm, 'void ').replace(/^export /gm, '')}\n}`)
        }
        catch (err) {
          wrong.push(`${page}: ${String((err as AggregateError).errors?.[0]?.message ?? err)}\n${code.slice(0, 160)}`)
        }
      }
    }
    expect(wrong).toEqual([])
  })
})
