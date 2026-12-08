import type { RedisClient } from 'bun'
import type { BundledScript, ScriptName } from './scripts'
import { createHash } from 'node:crypto'
import { BUNDLED_SCRIPTS } from './scripts'

export interface ScriptMetadata {
  name: string
  numberOfKeys: number
  lua: string
  sha: string
}

export interface Command {
  name: string
  options: {
    numberOfKeys: number
    lua: string
  }
}

export class ScriptLoaderError extends Error {
  readonly path?: string

  constructor(message: string, path?: string) {
    super(message)
    this.name = 'ScriptLoaderError'
    this.path = path
  }
}

export interface LocalScriptExecutor {
  execBundledScript: (name: ScriptName, keys: string[], args: string[]) => Promise<any>
}

function isLocalScriptExecutor(client: unknown): client is LocalScriptExecutor {
  return typeof client === 'object' && client !== null && typeof (client as LocalScriptExecutor).execBundledScript === 'function'
}

function sha1(content: string): string {
  return createHash('sha1').update(content).digest('hex')
}

export class ScriptLoader {
  private readonly scripts = new Map<ScriptName, ScriptMetadata>()
  private readonly loadedClients = new WeakMap<RedisClient, Promise<void>>()

  constructor() {
    for (const [name, script] of Object.entries(BUNDLED_SCRIPTS) as [ScriptName, BundledScript][]) {
      this.scripts.set(name, {
        name: script.name,
        numberOfKeys: script.numberOfKeys,
        lua: script.lua,
        sha: sha1(script.lua),
      })
    }
  }

  getScript(name: ScriptName): ScriptMetadata | undefined {
    return this.scripts.get(name)
  }

  /**
   * Load all bundled Lua scripts into a Redis client (concurrency-safe & idempotent).
   * For in-process drivers (memory/database), this is a zero-cost no-op.
   */
  async load(client: RedisClient, _dir?: string): Promise<void> {
    if (isLocalScriptExecutor(client)) {
      return
    }

    const existing = this.loadedClients.get(client)
    if (existing) {
      return existing
    }

    const loadPromise = (async () => {
      const entries = Array.from(this.scripts.values())
      await Promise.all(entries.map(async (meta) => {
        const sha = await client.send('SCRIPT', ['LOAD', meta.lua]) as string
        if (sha && sha !== meta.sha) {
          meta.sha = sha
        }
      }))
    })().catch((err) => {
      // Allow retry if initial load failed (e.g. transient disconnect)
      this.loadedClients.delete(client)
      throw err
    })

    this.loadedClients.set(client, loadPromise)
    return loadPromise
  }

  /**
   * Execute a bundled script atomically via EVALSHA (with automatic NOSCRIPT reload),
   * or via in-process atomic execution on Memory/Database drivers.
   */
  async execCommand(
    client: RedisClient,
    name: ScriptName,
    keys: string[] = [],
    args: string[] = [],
  ): Promise<any> {
    const meta = this.scripts.get(name)
    if (!meta) {
      throw new ScriptLoaderError(`Unknown bundled script: "${name}"`)
    }

    if (keys.length !== meta.numberOfKeys) {
      throw new ScriptLoaderError(
        `Script "${name}" expects ${meta.numberOfKeys} key(s), received ${keys.length}`,
      )
    }

    if (isLocalScriptExecutor(client)) {
      return client.execBundledScript(name, keys, args)
    }

    try {
      return await client.send('EVALSHA', [
        meta.sha,
        meta.numberOfKeys.toString(),
        ...keys,
        ...args,
      ])
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.toUpperCase().includes('NOSCRIPT')) {
        const result = await client.send('EVAL', [
          meta.lua,
          meta.numberOfKeys.toString(),
          ...keys,
          ...args,
        ])
        // Redis caches the script under its SHA1 upon EVAL, so subsequent EVALSHA calls succeed
        return result
      }
      throw err
    }
  }

  clearCache(): void {
    // Recompute static metadata if ever needed; WeakMap entries are GC'd with clients
  }
}
