#!/usr/bin/env bun
/**
 * Devtools dev server: runs the dashboard with demo queues over localhost.
 * `bun run dev -- --port 4401` to change the port.
 */
import process from 'node:process'
import { serveDashboard } from './src/serve-dashboard'

const args = process.argv.slice(2)
const portIndex = args.indexOf('--port')
const rawPort = portIndex >= 0 && args[portIndex + 1] ? Number.parseInt(args[portIndex + 1], 10) : 4400
const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 4400

const handle = await serveDashboard({ port, host: 'localhost', demo: true })

const shutdown = async () => {
  await handle.close()
  process.exit(0)
}

process.once('SIGINT', () => { void shutdown() })
process.once('SIGTERM', () => { void shutdown() })
