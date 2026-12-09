/**
 * The dsh-draw generation record: one durable record per completed generation
 * (tool call or panel regenerate), appended to the owning session log. On the
 * 0.2.3 host line it is an `ignorable` `plugin:dsh-draw/generated` plugin
 * record, outside the model-visible surface; older logs are still read through
 * the legacy `draw/generated` event declaration. It exists so quota accounting
 * and the durable audit trail are reconstructable from the log alone.
 *
 * Plugin paths append through {@link commitDrawGenerated}: it tries the
 * durable plugin record first and falls back to the adaptive legacy gate
 * (event-gate.ts) plus the in-memory ledger only when the host cannot append a
 * record. The fallback keeps a live session's quota exact but resets on
 * restart.
 *
 * @module dsh-draw/session-events
 */

import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { EventGate } from './event-gate.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One completed image generation: engine, standardized request, produced
     * bytes, and the durable attachment ids. Log-only UI/accounting state.
     */
    'draw/generated': DrawGeneratedEvent
  }

  interface PluginRecordMap {
    /**
     * Durable record of one completed generation (the 0.2.3+ plugin-record
     * surface). Written instead of `draw/generated`; old logs are still read
     * through the legacy event declaration above.
     */
    'plugin:dsh-draw/generated': DrawGeneratedEvent
  }
}

/** The stable plugin-record name carrying one completed generation. */
export const DRAW_PLUGIN_RECORD_TYPE = 'plugin:dsh-draw/generated'

/** Payload of the `draw/generated` session event. */
export interface DrawGeneratedEvent {
  /** Engine id that produced the images. */
  engine: string
  /** Engine model name. */
  model: string
  /** Who requested the generation: the tool body or a panel regenerate. */
  source: 'tool' | 'regenerate'
  /** The standardized prompt, verbatim from the model request. */
  prompt: string
  /** Standard size vocabulary value of the request. */
  size: 'square' | 'landscape' | 'portrait' | 'auto'
  /** Standard quality value of the request. */
  quality: 'low' | 'medium' | 'high' | 'auto'
  /** Number of images produced. */
  count: number
  /** Sum of the produced image byte lengths. */
  bytes: number
  /** Durable attachment ids in result order. */
  attachmentIds: readonly string[]
  /** Engine round-trip latency in milliseconds. */
  elapsedMs: number
}

/**
 * Append one durable generation record, ungated. Plugin paths use
 * {@link commitDrawGenerated} instead; this raw form remains for tests.
 *
 * @param session - owning session.
 * @param event - accounting payload.
 * @returns the committed sequence number.
 */
export function appendDrawGenerated(session: Session, event: DrawGeneratedEvent) {
  return appendPluginRecord(session, DRAW_PLUGIN_RECORD_TYPE, event)
}

/** The append face with the envelope option; only pre-0.1.2 host lines honor it. */
type EnvelopeAppend = (type: string, data: unknown, opts: { ignorable: boolean }) => unknown

/**
 * In-memory accounting ledger for hosts whose session log cannot carry
 * `draw/generated` safely (rc.6/rc.7 static whitelist and the envelope-less
 * `0.1.2-alpha.1`, which fails closed on unknown types at read).
 * Keyed by Session identity: the entries live exactly as long as the session.
 */
const fallbackLedger = new WeakMap<Session, DrawGeneratedEvent[]>()

/**
 * Commit one completed generation: append the `draw/generated` event when the
 * gate allows (with the ignorable envelope when required), otherwise record
 * the payload in the in-memory fallback ledger. A failed append degrades to
 * the same ledger and never breaks the draw.
 *
 * @param session - owning session.
 * @param event - accounting payload.
 * @param gate - the adaptive gate (event-gate.ts).
 * @param warn - log warning sink for append failures.
 */
export function commitDrawGenerated(session: Session, event: DrawGeneratedEvent, gate: EventGate, warn: (message: string) => void): void {
  // 0.2.3+ carries a durable plugin record. Try it first: it survives restart
  // and fork and never enters the model-visible surface. A host that predates
  // the plugin-record API (or a detached test double) throws here, and the
  // legacy gate/ledger path below keeps the draw working.
  try {
    appendPluginRecord(session, DRAW_PLUGIN_RECORD_TYPE, event)
    return
  } catch {
    // fall through to the legacy event gate
  }
  const decision = gate('draw/generated')
  if (decision.append) {
    try {
      if (decision.ignorable) {
        ;(session.append as unknown as EnvelopeAppend)('draw/generated', event, { ignorable: true })
      } else {
        session.append('draw/generated', event)
      }
      return
    } catch (error) {
      warn(`draw session event append failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const list = fallbackLedger.get(session) ?? []
  list.push(event)
  fallbackLedger.set(session, list)
}

/**
 * The in-memory fallback records of a session, in commit order. Populated
 * only while the host cannot carry `draw/generated` in the log; quota folds
 * these on top of the logged events.
 *
 * @param session - session whose ledger is read.
 * @returns the fallback payloads.
 */
export function fallbackDrawGeneratedEvents(session: Session): readonly DrawGeneratedEvent[] {
  return fallbackLedger.get(session) ?? []
}

/**
 * Collect the completed-generation records of a session in log order, from
 * both the durable `plugin:dsh-draw/generated` records and legacy
 * `draw/generated` events in older logs. Reader-side payload validation keeps
 * a corrupt or foreign record from poisoning quota folds.
 *
 * @param session - session whose log is scanned.
 * @returns the accounting payloads.
 */
export function drawGeneratedEvents(session: Session): readonly DrawGeneratedEvent[] {
  // `Session.snapshotEvents()` is deprecated on the 0.1.6 line ("new calls are
  // prohibited"), and this is an existing call. The migration target is the
  // optional `sessionQuery` service (`readSession(sessionId).events`, the
  // complete raw log — `readSurface` would NOT do: draw/generated is a
  // non-surface audit type). Migrating it is not a local edit: quota folding
  // (`quotaState` / `checkQuotaGenerations` / `checkQuotaBytes`) is synchronous
  // and consumed by the tool path, the Remote status snapshot and the card, so
  // the move turns that whole API async. Tracked for a dedicated card; the
  // `.events` fallback below stays for the pre-alpha.5 peer floor.
  const snapshot: readonly import('@deepseek-ai/dsh-session').SessionEvent[] = typeof session.snapshotEvents === 'function'
    ? session.snapshotEvents()
    : (session as unknown as { events: readonly import('@deepseek-ai/dsh-session').SessionEvent[] }).events
  const events: DrawGeneratedEvent[] = []
  for (const event of snapshot) {
    if (event.type === 'draw/generated') {
      if (isDrawGeneratedEvent(event.data)) events.push(event.data)
      continue
    }
    const record = pluginRecordOf(event)
    if (record?.type === DRAW_PLUGIN_RECORD_TYPE && isDrawGeneratedEvent(record.data)) events.push(record.data)
  }
  return events
}

/** Validate one live or restored generation payload before quota folds it. */
function isDrawGeneratedEvent(data: unknown): data is DrawGeneratedEvent {
  if (typeof data !== 'object' || data === null) return false
  const value = data as Record<string, unknown>
  return typeof value['engine'] === 'string'
    && typeof value['model'] === 'string'
    && (value['source'] === 'tool' || value['source'] === 'regenerate')
    && typeof value['prompt'] === 'string'
    && (value['size'] === 'square' || value['size'] === 'landscape' || value['size'] === 'portrait' || value['size'] === 'auto')
    && (value['quality'] === 'low' || value['quality'] === 'medium' || value['quality'] === 'high' || value['quality'] === 'auto')
    && typeof value['count'] === 'number'
    && typeof value['bytes'] === 'number'
    && Array.isArray(value['attachmentIds'])
    && value['attachmentIds'].every(item => typeof item === 'string')
    && typeof value['elapsedMs'] === 'number'
}
