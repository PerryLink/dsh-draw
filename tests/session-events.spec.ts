/**
 * The durable `plugin:dsh-draw/generated` record: append and fold, legacy
 * `draw/generated` read compatibility, plus the version tripwire that keeps
 * `src/version.ts` in lockstep with package.json.
 *
 * @module dsh-draw/test/session-events.spec
 */

import { Context } from '@deepseek-ai/cordis'
import { checkSessionLog, SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore, { Session } from '@deepseek-ai/dsh-session-store'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { appendDrawGenerated, drawGeneratedEvents } from '../src/session-events.ts'
import { PLUGIN_VERSION } from '../src/version.ts'
import { createTestSession } from './harness.ts'

describe('durable generation record', () => {
  it('appends one plugin record and folds it back in order', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    const session = createTestSession(ctx, SessionId('event-harness'))
    session.append('turn/start', { turn: 1 })
    appendDrawGenerated(session, {
      engine: 'openai', model: 'm', source: 'tool', prompt: 'p', size: 'square', quality: 'auto',
      count: 1, bytes: 42, attachmentIds: ['a1'], elapsedMs: 7,
    })
    const events = drawGeneratedEvents(session)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ engine: 'openai', bytes: 42, attachmentIds: ['a1'] })
    expect(session.snapshotEvents().filter(event => (event.type as string) === 'plugin:dsh-draw/generated')).toHaveLength(1)
  })

  it('still folds a legacy draw/generated event from an older log', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    const session = createTestSession(ctx, SessionId('event-legacy'))
    session.append('draw/generated', {
      engine: 'openai', model: 'm', source: 'tool', prompt: 'p', size: 'square', quality: 'auto',
      count: 1, bytes: 7, attachmentIds: ['a0'], elapsedMs: 3,
    })
    expect(drawGeneratedEvents(session)).toMatchObject([{ bytes: 7, attachmentIds: ['a0'] }])
  })

  it('folds the record back from a restored session log', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    const session = createTestSession(ctx, SessionId('event-restored'))
    appendDrawGenerated(session, {
      engine: 'openai', model: 'm', source: 'regenerate', prompt: 'p', size: 'square', quality: 'auto',
      count: 1, bytes: 21, attachmentIds: ['a2'], elapsedMs: 5,
    })
    const restoredData = new ArraySessionData(checkSessionLog(
      SessionId('event-restored'),
      session.header,
      session.snapshotEvents(),
      undefined,
      'snapshot',
    ), ctx.sessionData)
    const restored = Session.fromData(restoredData, { mode: 'restore' })
    expect(drawGeneratedEvents(restored)).toMatchObject([{ bytes: 21, attachmentIds: ['a2'] }])
  })
})

describe('version tripwire', () => {
  it('keeps src/version.ts in lockstep with package.json', () => {
    const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }
    expect(PLUGIN_VERSION).toBe(pkg.version)
  })
})
