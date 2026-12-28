import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const packageDir = resolve(import.meta.dir, '..')
const cwd = mkdtempSync(join(tmpdir(), 'bun-queue-pages-'))
afterAll(() => rmSync(cwd, { recursive: true, force: true }))

describe('dashboard pages', () => {
  it('serves every page complete from any working directory', async () => {
    const paths = readdirSync(join(packageDir, 'pages'), { recursive: true, encoding: 'utf8' })
      .filter(file => file.endsWith('.stx') && !file.startsWith('layouts'))
      .map(file => `/${file.slice(0, -'.stx'.length).replace('[id]', 'some%2Fid').replace(/^index$/, '')}`)
    expect(paths).toContain('/jobs/some%2Fid')

    const script = `
      const { serveDashboard } = await import(${JSON.stringify(join(packageDir, 'src/index.ts'))})
      const { port, close } = await serveDashboard({ port: 0, queues: [] })
      const pages = await Promise.all(${JSON.stringify([...paths, '/nope', '/layouts/default', '/jobs/a/b'])}.map(async (path) => {
        const response = await fetch('http://127.0.0.1:' + port + path)
        return [path, response.status, await response.text()]
      }))
      await Bun.write('pages.json', JSON.stringify(pages))
      await close()
    `
    const child = Bun.spawn(['bun', '-e', script], { cwd, stdout: 'ignore', stderr: 'inherit' })
    expect(await child.exited).toBe(0)

    for (const [path, status, html] of await Bun.file(join(cwd, 'pages.json')).json() as Array<[string, number, string]>) {
      expect([path, status]).toEqual([path, paths.includes(path) ? 200 : 404])
      if (status !== 200) continue
      // Everything but the chart libraries is part of the document
      expect(html).toContain('</html>')
      expect(html).not.toMatch(/import\s*\{[\w$\s,]*\}\s*from/)
      // One syntax error leaves the page empty, though it still answers with 200
      for (const [, attributes, code] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
        if (/\btype="(?!module|text\/javascript)/.test(attributes)) continue
        expect(() => new Bun.Transpiler({ loader: 'js' }).transformSync(code)).not.toThrow()
      }
      expect(Array.from(html.matchAll(/<(?:script|link)\s[^>]*(?:src|href)="([^"]+)"/g), match => new URL(match[1], 'http://local').host))
        .toEqual(['cdn.jsdelivr.net', 'cdn.jsdelivr.net'])
    }
  }, 30_000)
})
