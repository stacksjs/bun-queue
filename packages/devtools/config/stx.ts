import type { ApiRouteHandler } from '../src/api'
import { createApiRoutes, resolveConfig } from '../src/api'

const config = resolveConfig({})
const apiRoutes: Record<string, ApiRouteHandler> = createApiRoutes(config)

export interface StxDashboardConfig {
  componentsDir: string
  partialsDir: string
  app: {
    head: {
      title: string
      meta: Array<Record<string, string>>
      script: Array<Record<string, string | boolean>>
      bodyClass: string
    }
  }
  css: string
  router: {
    container: string
  }
  apiRoutes: Record<string, ApiRouteHandler>
}

const stxConfig: StxDashboardConfig = {
  componentsDir: 'components',
  partialsDir: 'partials',
  app: {
    head: {
      title: 'bun-queue Dashboard',
      meta: [
        { name: 'description', content: 'bun-queue job queue dashboard' },
      ],
      script: [
        { src: 'https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.min.js', defer: true, crossorigin: 'anonymous' },
        { src: 'https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js', defer: true, crossorigin: 'anonymous' },
      ],
      bodyClass: 'bg-[#0a0a0f] text-zinc-50 leading-relaxed min-h-screen',
    },
  },
  css: './crosswind.ts',
  router: {
    container: 'main',
  },
  apiRoutes,
}

export default stxConfig
