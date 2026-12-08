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
      script: [
        {
          src: 'https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.min.js',
          integrity: 'sha384-T/4KgSWuZEPozpPz7rnnp/5lDSnpY1VPJCojf1S81uTHS1E38qgLfMgVsAeRCWc4',
          defer: true,
          crossorigin: 'anonymous',
          referrerpolicy: 'no-referrer',
        },
        {
          src: 'https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js',
          integrity: 'sha384-CjloA8y00+1SDAUkjs099PVfnY2KmDC2BZnws9kh8D/lX1s46w6EPhpXdqMfjK6i',
          defer: true,
          crossorigin: 'anonymous',
          referrerpolicy: 'no-referrer',
        },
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
