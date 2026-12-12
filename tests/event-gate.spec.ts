/**
 * The adaptive session-event gate: host-known types append plainly, unknown
 * types append with the `ignorable` envelope only when the host honors it, and
 * are skipped otherwise — an unknown, unmarked event would make the session
 * refuse to load on restart under the rc.6/rc.7 static whitelist. On the 0.2.3
 * host line the legacy probe still reads false (the store reserves the
 * `ignorable` marker for `plugin:` records), but commits now go to the durable
 * `plugin:dsh-draw/generated` record; the fallback ledger remains for hosts
 * that cannot append a plugin record.
 *
 * @module dsh-draw/test/event-gate.spec
 */

import { Context } from '@deepseek-ai/cordis'
import { KNOWN_SESSION_EVENT_TYPES, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { describe, expect, it } from 'vitest'
import { makeEventGate, makeHostEventGate, probeIgnorableAppend } from '../src/event-gate.ts'
import { quotaState } from '../src/quota.ts'
import {
  commitDrawGenerated,
  drawGeneratedEvents,
  fallbackDrawGeneratedEvents,
  type DrawGeneratedEvent,
} from '../src/session-events.ts'
import { createTestSession } from './harness.ts'

function eventOf(over: Partial<DrawGeneratedEvent> = {}): DrawGeneratedEvent {
  return {
    engine: 'openai', model: 'm', source: 'tool', prompt: 'p', size: 'square', quality: 'auto',
    count: 1, bytes: 128, attachmentIds: ['att-1'], elapsedMs: 1, ...over,
  }
}

async function makeSession(id: string): Promise<import('@deepseek-ai/dsh-session').Session> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  return createTestSession(ctx, SessionId(id))
}

describe('makeEventGate', () => {
  it('appends host-known types plainly', () => {
    const gate = makeEventGate(KNOWN_SESSION_EVENT_TYPES, false)
    expect(gate('turn/start')).toEqual({ append: true, ignorable: false })
  })

  it('appends unknown types with the ignorable envelope when the host honors it', () => {
    const gate = makeEventGate(KNOWN_SESSION_EVENT_TYPES, true)
    expect(gate('draw/generated')).toEqual({ append: true, ignorable: true })
  })

  it('skips unknown types when the host cannot mark them ignorable', () => {
    const gate = makeEventGate(KNOWN_SESSION_EVENT_TYPES, false)
    expect(gate('draw/generated')).toEqual({ append: false, ignorable: false })
  })
})

describe('probeIgnorableAppend (0.2.3 host line)', () => {
  // Flips to true only when the host gains an envelope for non-plugin event
  // types; the gate assertions below stay valid under either reading.
  it('reads false: the 0.2.3 store does not stamp a non-plugin event', () => {
    expect(probeIgnorableAppend()).toBe(false)
  })

  it('makeHostEventGate gates draw/generated off but keeps host-known types', () => {
    const gate = makeHostEventGate()
    expect(gate('draw/generated')).toEqual({ append: false, ignorable: false })
    expect(gate('turn/start')).toEqual({ append: true, ignorable: false })
  })

  it('records the probe result and warns exactly once on the first refusal', () => {
    const warnings: string[] = []
    const gate = makeHostEventGate((message) => warnings.push(message))
    expect(gate.ignorableAppend).toBe(probeIgnorableAppend())
    expect(gate.knownTypes).toBe(KNOWN_SESSION_EVENT_TYPES)
    expect(gate('draw/generated')).toEqual({ append: false, ignorable: false })
    expect(gate('draw/generated')).toEqual({ append: false, ignorable: false })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('fallback ledger')
    // An admitted type never warns.
    expect(gate('turn/start')).toEqual({ append: true, ignorable: false })
    expect(warnings).toHaveLength(1)
  })
})

describe('commitDrawGenerated', () => {
  it('0.2.3 plugin record: the legacy gate stays closed but the audit is durable', async () => {
    const session = await makeSession('gate-closed')
    const gate = makeEventGate(KNOWN_SESSION_EVENT_TYPES, false)
    commitDrawGenerated(session, eventOf(), gate, () => {})
    expect(drawGeneratedEvents(session)).toHaveLength(1)
    expect(fallbackDrawGeneratedEvents(session)).toHaveLength(0)
    expect(session.snapshotEvents().filter(event => (event.type as string) === 'plugin:dsh-draw/generated')).toHaveLength(1)
    expect(quotaState(session)).toEqual({ generations: 1, bytes: 128 })
  })

  it('open gate: the durable plugin record still wins and no fallback entry is kept', async () => {
    const session = await makeSession('gate-open')
    const gate = makeEventGate(new Set([...KNOWN_SESSION_EVENT_TYPES, 'draw/generated']), false)
    commitDrawGenerated(session, eventOf({ bytes: 64 }), gate, () => {})
    expect(drawGeneratedEvents(session)).toHaveLength(1)
    expect(fallbackDrawGeneratedEvents(session)).toHaveLength(0)
    expect(quotaState(session)).toEqual({ generations: 1, bytes: 64 })
  })

  it('append failure: warns and degrades to the fallback ledger', async () => {
    const session = await makeSession('gate-throw')
    const gate = makeEventGate(new Set([...KNOWN_SESSION_EVENT_TYPES, 'draw/generated']), false)
    const warnings: string[] = []
    const throwing = Object.assign(Object.create(Object.getPrototypeOf(session)) as typeof session, session, {
      append: () => { throw new Error('append boom') },
    })
    commitDrawGenerated(throwing, eventOf({ bytes: 32 }), gate, (message) => warnings.push(message))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('append boom')
    expect(fallbackDrawGeneratedEvents(throwing)).toHaveLength(1)
    expect(quotaState(throwing)).toEqual({ generations: 1, bytes: 32 })
  })

  it('two commits accumulate as ordered durable records', async () => {
    const session = await makeSession('gate-accumulate')
    const gate = makeEventGate(KNOWN_SESSION_EVENT_TYPES, false)
    commitDrawGenerated(session, eventOf({ bytes: 10, prompt: 'first' }), gate, () => {})
    commitDrawGenerated(session, eventOf({ bytes: 20, prompt: 'second' }), gate, () => {})
    expect(drawGeneratedEvents(session).map(event => event.prompt)).toEqual(['first', 'second'])
    expect(fallbackDrawGeneratedEvents(session)).toHaveLength(0)
    expect(quotaState(session)).toEqual({ generations: 2, bytes: 30 })
  })
})
