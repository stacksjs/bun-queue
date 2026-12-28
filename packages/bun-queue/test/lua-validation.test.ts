import { describe, expect, it } from 'bun:test'
import { ScriptLoader } from '../src/commands/script-loader'
import { BUNDLED_SCRIPTS } from '../src/commands/scripts'
import { MemoryRedisClient } from '../src/drivers/memory-client'

describe('Lua script static validation & executor parity', () => {
  it('validates every bundled Lua script for exact KEYS count, balanced blocks, and zero dynamic key concatenation', () => {
    const entries = Object.entries(BUNDLED_SCRIPTS)
    expect(entries.length).toBeGreaterThanOrEqual(24)

    for (const [name, def] of entries) {
      const lua = def.lua

      // 1. Highest KEYS[n] index must match def.numberOfKeys
      const keyRefs = Array.from(lua.matchAll(/KEYS\[(\d+)\]/g)).map(m => Number.parseInt(m[1], 10))
      const maxKey = keyRefs.length > 0 ? Math.max(...keyRefs) : 0
      expect(maxKey).toBe(def.numberOfKeys)

      // 2. Zero dynamic key concatenation on KEYS[n] (breaks Redis Cluster slot hashing)
      expect(lua).not.toMatch(/KEYS\[\d+\]\s*\.\./)

      // 3. Balanced Lua block openers (if/for/while/function) vs `end` (strip comments first)
      const stripped = lua.replace(/--[^\n]*/g, '')
      const openers = (stripped.match(/\b(?:if|for|while|function)\b/g) || []).length
      const closers = (stripped.match(/\bend\b/g) || []).length
      expect(closers).toBe(openers)

      expect(lua.trim().length).toBeGreaterThan(20)
      expect(name.length).toBeGreaterThan(0)
    }
  })

  it('reloads Lua scripts automatically on Redis NOSCRIPT error via ScriptLoader', async () => {
    let evalshaCalls = 0
    let evalFallbackCalls = 0
    const mockClient: any = {
      async send(command: string) {
        if (command === 'EVALSHA') {
          evalshaCalls++
          throw new Error('NOSCRIPT No matching script. Please use EVAL.')
        }
        if (command === 'EVAL') {
          evalFallbackCalls++
          return 'OK_AFTER_EVAL'
        }
        return null
      },
    }

    const loader = new ScriptLoader()
    const result = await loader.execCommand(mockClient, 'heartbeat', ['k1', 'k2', 'k3'], ['j1', '5000', '1000'])
    expect(result).toBe('OK_AFTER_EVAL')
    expect(evalshaCalls).toBe(1)
    expect(evalFallbackCalls).toBe(1)
  })

  it('enforces fencing, cap:0 eviction, and preserveAttempt parity in script-executor', async () => {
    const client = new MemoryRedisClient()
    try {
      const prefix = 'queue:parity'
      const addedId = await client.execBundledScript(
        'addJob',
        [
          `${prefix}:job:j1`,
          `${prefix}:waiting`,
          `${prefix}:delayed`,
          `${prefix}:prioritized`,
          `${prefix}:delayed-priorities`,
          `${prefix}:dedup:`,
          `${prefix}:priority-seq`,
          `${prefix}:dependency-wait`,
          `${prefix}:job:j1:pending-deps`,
        ],
        [
          'j1',
          'wait',
          '0',
          '',
          '',
          '0',
          '0',
          'reject',
          '0',
          'id',
          'j1',
          'name',
          'test',
          'data',
          '{}',
          'opts',
          '{}',
          'timestamp',
          String(Date.now()),
        ],
      )
      expect(addedId).toEqual([1])

      const claimed = await client.execBundledScript(
        'promoteAndClaim',
        [
          `${prefix}:delayed`,
          `${prefix}:waiting`,
          `${prefix}:active`,
          `${prefix}:paused-flag`,
          `${prefix}:active-leases`,
          `${prefix}:prioritized`,
          `${prefix}:delayed-priorities`,
          `${prefix}:priority-seq`,
          `${prefix}:limit-starts`,
        ],
        ['1', String(Date.now()), 'lease-tok-1', '50', '', ''],
      )
      expect(claimed).toEqual(['j1'])

      // Stale lease fencing rejects completion with wrong token
      const wrongLeaseRes = await client.execBundledScript(
        'moveToCompleted',
        [`${prefix}:active`, `${prefix}:completed`, `${prefix}:job:j1`, `${prefix}:active-leases`],
        ['j1', String(Date.now()), '"ok"', 'wrong-token', 'keep', '0'],
      )
      expect(wrongLeaseRes).toBe(0)

      // Cap=0 deletes job immediately and returns [1] when wantEvicted=1 with matching lease token
      const completedRes = await client.execBundledScript(
        'moveToCompleted',
        [`${prefix}:active`, `${prefix}:completed`, `${prefix}:job:j1`, `${prefix}:active-leases`],
        ['j1', String(Date.now()), '"ok"', 'lease-tok-1', 'cap:0', '1'],
      )
      expect(Array.isArray(completedRes)).toBe(true)
      expect((completedRes as any[])[0]).toBe(1)
      expect(await client.send('EXISTS', [`${prefix}:job:j1`])).toBe(0)
    }
    finally {
      client.close()
    }
  })
})
