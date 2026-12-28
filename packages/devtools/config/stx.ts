export interface StxDashboardConfig {
  componentsDir: string
  partialsDir: string
  app: {
    head: {
      title: string
      meta: Array<Record<string, string>>
      bodyClass: string
    }
  }
  css: string
  router: {
    container: string
  }
}

const stxConfig: StxDashboardConfig = {
  componentsDir: 'components',
  partialsDir: 'partials',
  app: {
    head: {
      title: 'bun-queue Dashboard',
      meta: [
        { name: 'description', content: 'bun-queue job queue dashboard' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      ],
      bodyClass: 'bg-[#0a0a0f] text-zinc-50 leading-relaxed min-h-screen',
    },
  },
  css: './crosswind.ts',
  router: {
    container: 'main',
  },
}

export default stxConfig
