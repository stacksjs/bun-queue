#!/usr/bin/env bun
/**
 * Devtools dev server: the dashboard over the default queue configuration.
 * `bun run dev -- --port 4401` to change the port.
 */
import { serveDashboard } from './src/serve-dashboard'

const args = process.argv.slice(2)
const portIndex = args.indexOf('--port')
const port = portIndex >= 0 && args[portIndex + 1] ? Number(args[portIndex + 1]) : 4400

await serveDashboard({ port, host: 'localhost', broadcastPort: false })
