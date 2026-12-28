import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import stxConfig from '../config/stx'

export interface DashboardPage {
  html: string
  etag: string
}

interface PageRoute {
  /** File path below the pages folder without its extension, such as `jobs/[id]`. */
  name: string
  file: string
  pattern: RegExp
}

/** The package's own folder: this module runs from `src/` as well as from `dist/chunks/`. */
function findPackageRoot(): string {
  let dir = import.meta.dir
  while (!existsSync(join(dir, 'package.json')) && dirname(dir) !== dir) dir = dirname(dir)
  return dir
}

const packageRoot = findPackageRoot()
const sourceDirs = ['pages', 'components', 'partials', 'stores', 'functions', 'config'].map(dir => join(packageRoot, dir))
const pagesDir = join(packageRoot, 'pages')
const layoutsDir = join(pagesDir, 'layouts')
const builtPagesDir = join(packageRoot, 'dist', 'pages')
const runsFromBuild = !relative(join(packageRoot, 'dist'), import.meta.dir).startsWith('..')

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
}

function discoverRoutes(dir: string, extension: string): PageRoute[] {
  return listFiles(dir)
    .filter(file => file.endsWith(extension) && !file.startsWith(layoutsDir))
    .map((file) => {
      const name = relative(dir, file).replaceAll('\\', '/').slice(0, -extension.length)
      const path = name === 'index' ? '' : name
      const pattern = path.split('/').map(part => /^\[.+\]$/.test(part) ? '[^/]+' : RegExp.escape(part)).join('/')
      return { name, file, pattern: new RegExp(`^/${pattern}$`) }
    })
    // `/jobs/new` goes to a page of that name before `/jobs/[id]`
    .sort((a, b) => Number(a.name.includes('[')) - Number(b.name.includes('[')))
}

function toPage(html: string): DashboardPage {
  return { html, etag: `"${createHash('sha256').update(html).digest('hex').slice(0, 16)}"` }
}

/**
 * Render one page to a self-contained document: styles, runtime, router and scripts are inlined.
 * Pages read the route and their data in the browser, so one document serves every request.
 */
async function renderPage(file: string, minifyClient = false): Promise<string> {
  const stx = await import('@stacksjs/stx') as any
  const context = { __filename: file, __dirname: dirname(file), __stx_runtime_head: {}, __stx_head_preset: true }
  const html = await stx.processDirectives(await Bun.file(file).text(), context, file, {
    ...stx.defaultConfig,
    root: packageRoot,
    componentsDir: join(packageRoot, stxConfig.componentsDir),
    partialsDir: join(packageRoot, stxConfig.partialsDir),
    storesDir: join(packageRoot, 'stores'),
    layoutsDir,
    autoShell: true,
    ssr: true,
    minifyClient,
    app: stxConfig.app,
    router: stxConfig.router,
  }, new Set<string>())
  // stx only logs a failed bundle, and leaves a script that throws in the browser
  const failure = html.match(/\[stx\] [^\n]*? cannot load \(#\d+\): ([^\n]*?)"\);/)
  if (failure) throw new Error(`Could not bundle the scripts of ${file}: ${failure[1]}`)
  return stx.injectRouterScript(html, { container: stxConfig.router.container })
}

/** Render every page to `dist/pages`, which is what the published package serves. */
export async function buildPages(): Promise<void> {
  for (const { name, file } of discoverRoutes(pagesDir, '.stx')) {
    await Bun.write(resolve(builtPagesDir, `${name}.html`), await renderPage(file, true))
  }
}

/**
 * Look up dashboard pages by URL path: pre-rendered ones in the published package, and pages
 * rendered from source, again after each edit, while developing.
 */
export function createPageLoader(): (pathname: string) => Promise<DashboardPage | null> {
  const routes = runsFromBuild ? discoverRoutes(builtPagesDir, '.html') : discoverRoutes(pagesDir, '.stx')
  const cache = new Map<string, { version: number, page: Promise<DashboardPage> }>()
  // One page at a time: builds of the shared layout would overwrite each other's files
  let lastRender: Promise<unknown> = Promise.resolve()
  const load = (file: string): Promise<string> => {
    if (runsFromBuild) return Bun.file(file).text()
    const render = lastRender.then(() => renderPage(file))
    lastRender = render.catch(() => {})
    return render
  }

  return async (pathname) => {
    const path = pathname.replace(/(?<=.)\/+$/, '')
    const route = routes.find(candidate => candidate.pattern.test(path))
    if (!route) return null

    // A page also changes with its layout, partials, stores and helpers
    const version = runsFromBuild ? 0 : Math.max(...sourceDirs.flatMap(listFiles).map(file => statSync(file).mtimeMs))
    let entry = cache.get(route.name)
    if (entry?.version !== version) {
      entry = { version, page: load(route.file).then(toPage) }
      cache.set(route.name, entry)
      entry.page.catch(() => cache.delete(route.name))
    }
    return entry.page
  }
}
