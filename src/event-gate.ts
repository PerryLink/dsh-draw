/**
 * The session-event adaptive gate. `draw/generated` is declared only in this
 * package's types, so it sits outside every host's `KNOWN_SESSION_EVENT_TYPES`:
 * hosts whose session reader validates a static whitelist (rc.6/rc.7) refuse to
 * reopen a session containing the event unless it carries the `ignorable`
 * envelope — and those hosts' `Session.append` cannot stamp it. The
 * `0.1.2-alpha.1` host removed the envelope entirely and fails closed on
 * unknown event types at read, so the probe never reports support there. The
 * gate therefore appends only when the type is host-known or a mount-time
 * probe proves envelope support; otherwise the accounting payload goes to the
 * in-memory fallback ledger (see session-events.ts) so quota keeps working for
 * the live session without poisoning the log.
 *
 * @module dsh-draw/event-gate
 */

import { checkSessionLog, KNOWN_SESSION_EVENT_TYPES, SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

/** One gate decision: whether to append, and whether to mark ignorable. */
export interface EventGateDecision {
  /** Append the event to the session log. */
  append: boolean
  /** Stamp the `ignorable` envelope (only meaningful when append). */
  ignorable: boolean
}

/** Decision function over session event types. */
export type EventGate = (type: string) => EventGateDecision

/**
 * Build the gate: host-known types append plainly; unknown types append with
 * the ignorable envelope only when the host append honors it; everything else
 * is skipped — an unknown, unmarked event would make the session refuse to
 * load on restart under the rc.6/rc.7 static whitelist.
 *
 * @param knownTypes - the host's KNOWN_SESSION_EVENT_TYPES.
 * @param ignorableAppend - whether the host append stamps the envelope.
 * @returns the decision function.
 */
export function makeEventGate(knownTypes: ReadonlySet<string>, ignorableAppend = false): EventGate {
  return (type) => {
    if (knownTypes.has(type)) return { append: true, ignorable: false }
    if (ignorableAppend) return { append: true, ignorable: true }
    return { append: false, ignorable: false }
  }
}

/** The append face the probe needs; envelope-less hosts declare no options parameter. */
type EnvelopeAppend = (type: string, data: unknown, opts: { ignorable: boolean }) => { ignorable?: boolean } | undefined

/**
 * Probe whether the host `Session.append` stamps the ignorable envelope. Runs
 * on a fully detached Session over array-backed data — never host persistence
 * — appending one probe event with `{ ignorable: true }` and reading the
 * marker back. rc.6's append silently drops the unknown options key (probe
 * false), the envelope-less `0.1.2-alpha.1` append takes no options at all
 * (probe false), and the `0.2.3` store reserves `ignorable` for `plugin:`
 * records, so it also probes false. Every failure is contained as
 * "unsupported".
 *
 * @param sessionData - the host's sessionData service the detached data binds;
 * omitted means "cannot probe" and reports unsupported (fail closed).
 * @returns whether the envelope is honored.
 */
export function probeIgnorableAppend(sessionData?: SessionDataService): boolean {
  try {
    if (sessionData === undefined) return false
    const id = SessionId('dsh-draw-probe')
    const data = new ArraySessionData(checkSessionLog(id, undefined, undefined, undefined, 'snapshot'), sessionData)
    const session = Session.fromData(data, { mode: 'create' })
    const event = (session.append as unknown as EnvelopeAppend)('draw/generated', {
      engine: 'probe',
      model: 'probe',
      source: 'tool',
      prompt: 'probe',
      size: 'auto',
      quality: 'auto',
      count: 0,
      bytes: 0,
      attachmentIds: [],
      elapsedMs: 0,
    }, { ignorable: true })
    return event?.ignorable === true
  } catch {
    return false
  }
}

/**
 * The host gate: the decision function plus the probe result it was built
 * from. The result is recorded on the function instead of being thrown away,
 * so status surfaces can report which regime the session is in.
 */
export interface HostEventGate extends EventGate {
  /** Whether the mount-time probe found `ignorable` envelope support. */
  readonly ignorableAppend: boolean
  /** The host-known type set the gate was built over. */
  readonly knownTypes: ReadonlySet<string>
}

/**
 * The gate over the host's known types plus the probed envelope support.
 *
 * A refusal used to be completely silent: the accounting moved to the
 * in-memory fallback ledger and nothing said so. The first refusal now warns
 * once through `warn` (the mount-time probe result is also readable on the
 * returned function), so a degraded session is visible without spamming the
 * log on every commit.
 *
 * @param warn - sink for the one-time degradation warning.
 * @param sessionData - the host's sessionData service forwarded to the detached probe.
 * @returns the gate carrying its probe result.
 */
export function makeHostEventGate(
  warn: (message: string) => void = () => {},
  sessionData?: SessionDataService,
): HostEventGate {
  const ignorableAppend = probeIgnorableAppend(sessionData)
  const gate = makeEventGate(KNOWN_SESSION_EVENT_TYPES, ignorableAppend)
  let warned = false
  const hostGate = ((type: string): EventGateDecision => {
    const decision = gate(type)
    if (!decision.append && !warned) {
      warned = true
      warn(
        'dsh-draw: this host neither knows the draw/generated event type nor honors the ignorable envelope, '
        + 'so the audit event is not written; the in-memory fallback ledger keeps quota exact for this session '
        + 'and resets when the session restarts',
      )
    }
    return decision
  }) as HostEventGate
  Object.defineProperties(hostGate, {
    ignorableAppend: { value: ignorableAppend, enumerable: true },
    knownTypes: { value: KNOWN_SESSION_EVENT_TYPES, enumerable: true },
  })
  return hostGate
}
