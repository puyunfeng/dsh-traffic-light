import type { Context } from '@deepseek-ai/cordis'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
} from '@deepseek-ai/dsh-session'

/**
 * Minimal official persistence face used by the traffic-light adapter.
 *
 * DSH 0.2 exposes stored sessions as header-only snapshots (`list`) plus
 * per-session read handles (`open`), replacing the 0.1 `listSnapshots` /
 * `inspect` pair. The adapter deliberately declares only what it uses so a
 * backend swap does not drag the whole persistence contract in here.
 */
export interface PersistenceSnapshot {
  readonly header: SessionHeader
  /** Opaque change token comparable only against revisions of the same session. */
  readonly revision: unknown
}

/** Read-only channel over one stored session log. */
export interface PersistenceReadHandle {
  readonly header: SessionHeader
  read(): Promise<{ readonly events: readonly SessionEvent[] }>
  close(): Promise<void>
}

export interface SessionPersistencePort {
  list(options?: { signal?: AbortSignal }): Promise<readonly PersistenceSnapshot[]>
  open(id: SessionId, access: 'read', options?: { signal?: AbortSignal }): Promise<PersistenceReadHandle>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionPersistence: SessionPersistencePort
  }
}
