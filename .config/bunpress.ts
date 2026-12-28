import type { BunPressConfig } from '@stacksjs/bunpress'

const config: BunPressConfig = {
  title: 'bun-queue',
  description: 'A high-performance Redis, Valkey, Dragonfly, SQLite, and in-memory job queue built for Bun.',
  url: 'https://bun-queue.stacksjs.org',

  themeConfig: {
    socialLinks: [
      { icon: 'github', link: 'https://github.com/stacksjs/bun-queue' },
      { icon: 'discord', link: 'https://discord.gg/stacksjs' },
      { icon: 'twitter', link: 'https://twitter.com/stacksjs' },
    ],
    colors: {
      primary: '#EF4444',
    },
  },

  nav: [
    { text: 'Guide', link: '/guide/getting-started' },
    { text: 'Dashboard', link: '/guide/dashboard' },
    { text: 'API Reference', link: '/api-reference' },
    { text: 'GitHub', link: 'https://github.com/stacksjs/bun-queue' },
  ],

  sidebar: [
    {
      text: 'Introduction',
      items: [
        { text: 'What is bun-queue?', link: '/index' },
        { text: 'Getting Started', link: '/guide/getting-started' },
        { text: 'Installation', link: '/install' },
        { text: 'Configuration', link: '/configuration' },
      ],
    },
    {
      text: 'Core Guide',
      items: [
        { text: 'Creating Jobs', link: '/guide/jobs' },
        { text: 'Workers & Concurrency', link: '/guide/workers' },
        { text: 'Failed Jobs & Retries', link: '/guide/failed' },
        { text: 'Cron Scheduling', link: '/guide/cron' },
      ],
    },
    {
      text: 'Features',
      items: [
        { text: 'Priority Queues', link: '/guide/priority' },
        { text: 'Rate Limiting', link: '/guide/rate-limiting' },
        { text: 'Dead Letter Queues', link: '/guide/dead-letter-queue' },
        { text: 'Distributed Locks', link: '/guide/distributed-locks' },
        { text: 'Monitoring Dashboard', link: '/guide/dashboard' },
      ],
    },
    {
      text: 'Reference',
      items: [
        { text: 'API Reference', link: '/api-reference' },
        { text: 'Command Line', link: '/cli' },
        { text: 'Cron Expressions', link: '/cron-expressions' },
      ],
    },
  ],

  head: [
    ['meta', { name: 'author', content: 'Stacks.js' }],
    ['meta', { name: 'keywords', content: 'bun, queue, job queue, redis, valkey, dragonfly, sqlite, worker, cron, typescript' }],
  ],
}

export default config
