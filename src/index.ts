import { watch, type FSWatcher } from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-user-approval'
import Schema from '@deepseek-ai/schemastery'
import { DesktopProcessController } from './desktop-process.js'
import { registerRoutes, SseHub, workspaceSwitchInjections } from './http.js'
import type { SessionView } from './contracts.js'
import { readDshLocalePreference, type DshLocale } from './locale.js'
import type { SessionSwitchGroup } from './session-settings.js'
import { resolveSessionSettingsFilePath, SessionSettingsStore } from './session-settings.js'
import { resolveStateFilePath, StateFilePublisher } from './state-file.js'
import { TrafficLightStore } from './store.js'
import type {} from './session-persistence.js'
import type { WorkspaceRecord } from './workspace-settings.js'

export const name = 'dsh-traffic-light'
const dshLocaleSettingsNamespace = 'locale' as SettingsNamespace
export const inject = [
  'agents',
  'sessions',
  'sessionPersistence',
  'webServer',
  'workspaceRegistry',
]

export interface Config {
  basePath: string
  completedHoldMs: number
  stateFile: string
  settingsFile: string
  desktopExecutable: string
  /** Live value: settings edits apply without remounting the plugin. */
  opacity: Volatile<number>
}

// Deliberately un-annotated: schemastery types a volatile field as
// `Volatile<T>` on output, while the interface above names that runtime shape.
export const Config = Schema.object({
  basePath: Schema.string().default('/dsh-traffic-light'),
  completedHoldMs: Schema.number().min(0).max(86_400_000).default(90_000),
  stateFile: Schema.string().default(''),
  settingsFile: Schema.string().default(''),
  desktopExecutable: Schema.string().default(''),
  opacity: Schema.number().min(0.2).max(1).volatile().default(1)
    .description('Opacity of the floating traffic light (0.2–1).'),
})

export function apply(ctx: Context, config: Config): void {
  assertBasePath(config.basePath)

  let localePreference: DshLocale | undefined
  /** Read-only settings projection kept for the diagnostics endpoint. */
  let describeSettings: (() => unknown) | undefined
  ctx.inject(['settings'], settingsCtx => {
    describeSettings = () => settingsCtx.settings.describe().map(descriptor => ({
      ns: String(descriptor.ns),
      fields: Object.keys((descriptor.value ?? {}) as Record<string, unknown>),
    }))
    // DSH 0.2 replaced the `settings.get(namespace)` lookup with schema-derived
    // descriptors, so the explicit locale preference arrives through the same
    // `describe()` projection the Settings UI reads.
    const refreshLocalePreference = () => {
      try {
        const descriptor = settingsCtx.settings
          .describe()
          .find(candidate => candidate.ns === dshLocaleSettingsNamespace)
        localePreference = readDshLocalePreference(descriptor?.value)
      } catch {
        localePreference = undefined
      }
    }
    refreshLocalePreference()
    return settingsCtx.on('settings/document-updated', namespace => {
      if (namespace === dshLocaleSettingsNamespace) refreshLocalePreference()
    })
  })

  const store = new TrafficLightStore(config.completedHoldMs)
  const webRoot = fileURLToPath(new URL('../web/', import.meta.url))
  const projectRoot = fileURLToPath(new URL('../../', import.meta.url))
  const sse = new SseHub(() => store.snapshot())
  const logger = ctx.logger(name)
  const stateFile = new StateFilePublisher(
    resolveStateFilePath(config.stateFile),
    error => { logger.warn('Failed to publish desktop state file', error) },
  )
  // Page-side diagnostics for the DOM-injection adapter: the browser cannot
  // reach the Host log, so the injected script POSTs what it observed and the
  // Host appends it next to the state file. Bounded so a runaway page cannot
  // grow it without limit.
  const debugLogPath = join(dirname(stateFile.path), 'debug.log')
  let debugBytes = 0
  const report = (event: string, detail?: unknown): void => {
    if (debugBytes > 1_000_000) return
    const line = `${JSON.stringify({ at: Date.now(), event, detail })}\n`
    debugBytes += line.length
    void appendFile(debugLogPath, line, { mode: 0o600 }).catch(() => {})
  }

  const sessionSettings = new SessionSettingsStore(
    resolveSessionSettingsFilePath(config.settingsFile),
    error => { logger.warn('Failed to load or save Session settings', error) },
  )
  const desktop = new DesktopProcessController(
    projectRoot,
    stateFile.path,
    sessionSettings.path,
    config.desktopExecutable,
    { warn: (message, error) => { logger.warn(message, error) } },
  )

  // Prepare Electron after the Host gets a chance to finish its own startup.
  // This does not open a desktop window.  It only restores the normal Electron
  // install step that DSH's guarded pnpm installation may have skipped.
  ctx.effect(() => {
    const timer = setTimeout(() => { void desktop.prewarmRuntime() }, 0)
    return () => { clearTimeout(timer) }
  }, 'dsh-traffic-light.desktop-runtime-prewarm')

  const officialWorkspaces = (): WorkspaceRecord[] => ctx.workspaceRegistry.list().map(workspace => ({
    id: String(workspace.id),
    path: workspace.path,
    title: workspace.title,
    sessionIds: (workspace.sessionIds ?? []).map(String),
  }))

  const desktopSnapshot = (snapshot = store.snapshot()) => {
    return {
      ...snapshot,
      enabledSessionIds: sessionSettings.enabledIds(),
      opacity: config.opacity.get(),
    }
  }

  const publishDesktop = async (snapshot = store.snapshot(), online = true): Promise<void> => {
    await sessionSettings.ready
    await stateFile.publish(desktopSnapshot(snapshot), online)
  }

  const syncDesktopProcess = async (): Promise<void> => {
    await desktop.setDesiredRunning(sessionSettings.enabledIds().length > 0)
  }

  ctx.effect(() => {
    let active = true
    let watcher: FSWatcher | undefined
    let refreshTimer: NodeJS.Timeout | undefined

    const refreshFromDisk = () => {
      if (!active || refreshTimer !== undefined) return
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void (async () => {
          try {
            await sessionSettings.reload()
            if (!active) return
            await publishDesktop()
            await syncDesktopProcess()
          } catch (error) {
            logger.warn('Failed to refresh Session settings changed by desktop', error)
          }
        })()
      }, 50)
    }

    void (async () => {
      await sessionSettings.ready
      if (!active) return
      const directory = dirname(sessionSettings.path)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      if (!active) return
      try {
        watcher = watch(directory, { persistent: false }, (_event, filename) => {
          if (filename === null || filename.toString() === basename(sessionSettings.path)) {
            refreshFromDisk()
          }
        })
      } catch (error) {
        logger.warn('Failed to watch Session settings for desktop changes', error)
      }
    })()

    return () => {
      active = false
      watcher?.close()
      if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    }
  }, 'dsh-traffic-light.session-settings-relay')

  const migrateSessionSettings = async (): Promise<void> => {
    await sessionSettings.ready
    await sessionSettings.migrateLegacyWorkspaceIds(officialWorkspaces())
  }

  // A Session can remain visible in the official Workspace browser after its
  // live Agent/Session object has been disposed. The live store alone therefore
  // misses exactly the historical Session that a second workspace switch needs.
  // Re-adopt those official persisted logs by revision, while live sessions keep
  // their event-stream fast path.
  const persistedRevisions = new Map<string, string>()
  ctx.effect(() => {
    let active = true

    const adoptPersistedSessions = async (): Promise<void> => {
      let snapshots: Awaited<ReturnType<typeof ctx.sessionPersistence.list>>
      try {
        snapshots = await ctx.sessionPersistence.list()
      } catch (error) {
        logger.warn('Failed to list persisted sessions for traffic-light adoption', error)
        return
      }

      const liveIds = new Set(ctx.sessions.list().map(session => String(session.id)))
      for (const snapshot of snapshots) {
        if (!active) return
        const id = String(snapshot.header.id)
        if (liveIds.has(id)) {
          persistedRevisions.delete(id)
          continue
        }

        const revision = JSON.stringify(snapshot.revision)
        if (persistedRevisions.get(id) === revision) continue
        let handle: Awaited<ReturnType<typeof ctx.sessionPersistence.open>> | undefined
        try {
          handle = await ctx.sessionPersistence.open(snapshot.header.id, 'read')
          const { events } = await handle.read()
          if (!active) return
          store.ingestSession(registrationForHeader(snapshot.header), events)
          persistedRevisions.set(id, revision)
        } catch (error) {
          logger.warn(`Failed to read persisted Session ${id}`, error)
        } finally {
          if (handle !== undefined) {
            try {
              await handle.close()
            } catch (error) {
              logger.warn(`Failed to close persisted Session ${id}`, error)
            }
          }
        }
      }
    }

    void adoptPersistedSessions()
    const timer = setInterval(() => { void adoptPersistedSessions() }, 3_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, 'dsh-traffic-light.persisted-session-adoption')

  const diagnose = (): unknown => {
    let clientEntries: unknown = 'unavailable'
    try {
      const registry = (ctx as unknown as {
        clientModules?: { graph: () => { entries: readonly { id: string; url: string; immediately?: boolean }[] } }
      }).clientModules
      const entries = registry?.graph().entries
      if (Array.isArray(entries)) {
        clientEntries = entries
          .filter(entry => entry.id.includes('traffic'))
          .map(entry => ({ id: entry.id, url: entry.url, immediately: entry.immediately === true }))
      }
    } catch (error) {
      clientEntries = `error: ${String(error)}`
    }
    let settings: unknown = 'unavailable'
    try {
      settings = describeSettings?.() ?? 'unavailable'
    } catch (error) {
      settings = `error: ${String(error)}`
    }
    return { opacity: config.opacity.get(), settings, clientEntries }
  }

  ctx.effect(() => {
    const disposeRoutes = registerRoutes({
      basePath: config.basePath,
      webRoot,
      webServer: ctx.webServer,
      snapshot: () => store.snapshot(),
      reset: () => {
        store.resetTerminalStates()
        return store.snapshot()
      },
      sessions: async () => {
        await migrateSessionSettings()
        return sessionSettings.snapshot(buildSessionSwitchGroups(
          officialWorkspaces(),
          store.snapshot().sessions,
          sessionSettings,
        ))
      },
      localePreference: () => localePreference,
      toggleSession: async (sessionId, enabled) => {
        await migrateSessionSettings()
        const sessions = store.snapshot().sessions
        if (!sessions.some(session => session.id === sessionId)) {
          throw new Error(`Unknown Session: ${sessionId}`)
        }
        await sessionSettings.setEnabled(sessionId, enabled)
        await publishDesktop()
        await syncDesktopProcess()
        return sessionSettings.snapshot(buildSessionSwitchGroups(
          officialWorkspaces(),
          store.snapshot().sessions,
          sessionSettings,
        ))
      },
      sse,
      report,
      diagnose,
    })
    const disposeInjections = registerIndexInjections(ctx, config.basePath)
    return () => {
      disposeInjections()
      disposeRoutes()
    }
  }, 'dsh-traffic-light.routes')

  ctx.effect(() => {
    const unsubscribe = store.subscribe(snapshot => {
      sse.broadcast(snapshot)
      void publishDesktop(snapshot)
    })
    let active = true
    void (async () => {
      await migrateSessionSettings()
      if (!active) return
      await publishDesktop()
      if (active) await syncDesktopProcess()
    })()
    return async () => {
      active = false
      unsubscribe()
      await publishDesktop(store.snapshot(), false)
      desktop.dispose()
    }
  }, 'dsh-traffic-light.snapshot-relay')

  ctx.effect(() => {
    const sweepTimer = setInterval(() => { store.sweep() }, 1_000)
    const stateHeartbeat = setInterval(() => { void publishDesktop() }, 5_000)
    const pingTimer = setInterval(() => { sse.ping() }, 15_000)
    return () => {
      clearInterval(sweepTimer)
      clearInterval(stateHeartbeat)
      clearInterval(pingTimer)
      sse.close()
    }
  }, 'dsh-traffic-light.timers')

  // Register listeners before the adoption sweep. If an event lands during the
  // sweep, the Session log already contains it and the store's seq guard keeps
  // the replay plus live callback idempotent.
  ctx.on('session/created', (session) => {
    persistedRevisions.delete(String(session.id))
    store.ingestSession(registrationForSession(session), sessionLog(session))
  })
  ctx.on('session/event', (session, event) => {
    store.recordSessionEvent(String(session.id), event)
  })
  ctx.on('session/disposed', (session) => {
    persistedRevisions.delete(String(session.id))
    store.removeSession(String(session.id))
  })

  ctx.on('agent/created', ({ agent }) => {
    store.markAgentCreated(registrationForAgent(agent))
  })
  ctx.on('agent/disposed', ({ agent }) => {
    store.markAgentDisposed(String(agent.id))
  })
  ctx.on('agent/status', ({ agent, status }) => {
    store.setAgentStatus(String(agent.id), status)
  })
  ctx.on('agent/error', ({ agent, error }) => {
    store.recordAgentError(String(agent.id), error)
  })
  ctx.on('agent-loop/config-start-failed', ({ sessionId, error }) => {
    store.recordConfigStartFailure(String(sessionId), error)
  })

  const agents = new Map(ctx.agents.list().map(agent => [String(agent.id), agent]))
  for (const session of ctx.sessions.list()) {
    const agent = agents.get(String(session.id))
    store.ingestSession({
      ...registrationForSession(session),
      agentLive: agent !== undefined,
      driverStatus: agent?.status ?? 'idle',
    }, sessionLog(session))
  }
}

function buildSessionSwitchGroups(
  workspaces: readonly WorkspaceRecord[],
  sessions: readonly SessionView[],
  settings: SessionSettingsStore,
): SessionSwitchGroup[] {
  const byId = new Map(sessions.map(session => [session.id, session]))
  const claimed = new Set<string>()
  const enabledIds = new Set(settings.enabledIds())
  const groups: SessionSwitchGroup[] = []

  for (const workspace of workspaces) {
    const groupSessions = (workspace.sessionIds ?? [])
      .map(String)
      .map(id => {
        claimed.add(id)
        return byId.get(id)
      })
      .filter((session): session is SessionView => session !== undefined)
      .map(session => sessionSwitchView(session, enabledIds))
    groups.push({ id: workspace.id, title: workspace.title, sessions: groupSessions })
  }

  const ungrouped = sessions
    .filter(session => !claimed.has(session.id))
    .map(session => sessionSwitchView(session, enabledIds))
  if (ungrouped.length > 0) {
    groups.push({ id: '__ungrouped__', title: '未分组', sessions: ungrouped })
  }
  return groups
}

function sessionSwitchView(session: SessionView, enabledIds: ReadonlySet<string>) {
  return {
    id: session.id,
    label: session.name,
    shortId: session.shortId,
    enabled: enabledIds.has(session.id),
    visible: session.lastEvent !== undefined || session.agentLive || session.state !== 'idle',
  }
}

function registrationForSession(session: Session) {
  const registration: {
    id: string
    cwd?: string
    createdAt: number
    parentSession?: string
    origin?: 'subagent'
    sessionLive: boolean
  } = {
    id: String(session.id),
    createdAt: session.header.createdAt,
    sessionLive: true,
  }
  if (session.header.cwd !== undefined) registration.cwd = session.header.cwd
  if (session.header.parentSession !== undefined) registration.parentSession = String(session.header.parentSession)
  if (session.header.origin !== undefined) registration.origin = session.header.origin
  return registration
}

function registrationForHeader(header: SessionHeader) {
  const registration: {
    id: string
    cwd?: string
    createdAt: number
    parentSession?: string
    origin?: 'subagent'
    agentLive: boolean
    sessionLive: boolean
    driverStatus: 'idle'
  } = {
    id: String(header.id),
    createdAt: header.createdAt,
    agentLive: false,
    sessionLive: false,
    driverStatus: 'idle',
  }
  if (header.cwd !== undefined) registration.cwd = header.cwd
  if (header.parentSession !== undefined) registration.parentSession = String(header.parentSession)
  if (header.origin !== undefined) registration.origin = header.origin
  return registration
}

function registrationForAgent(agent: Agent) {
  return {
    ...registrationForSession(agent.session),
    agentLive: true,
    driverStatus: agent.status,
  }
}

/**
 * DSH 0.2 deprecates synchronous Session-log reads in favour of projections,
 * but a traffic light must know the state of a Session that is already
 * mid-turn or waiting on an approval. Until an official turn/approval
 * projection exists, the canonical log compiled from the agent's point of
 * view is the only complete source; the call stays behind this one adapter.
 */
function sessionLog(session: Session): readonly SessionEvent[] {
  return session.snapshotEvents()
}

/**
 * Contribute the page assets as structured index rows. DSH renders the same
 * table for a served `index.html` and hands it to the Desktop shell's boot
 * payload, so this reaches the Desktop app where a raw `tapIndex` transform
 * would be dropped.
 * @param ctx - plugin context owning the listener.
 * @param basePath - plugin URL prefix.
 * @returns disposer removing the listener.
 */
function registerIndexInjections(ctx: Context, basePath: string): () => void {
  return ctx.on('webserver/index-inject', table => {
    table.push(...workspaceSwitchInjections(basePath))
  })
}

function assertBasePath(basePath: string): void {
  if (!/^\/[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(basePath)
    || basePath.endsWith('/')
    || basePath.includes('//')) {
    throw new Error('dsh-traffic-light basePath must be an absolute URL path without a trailing slash')
  }
}

export { TrafficLightStore } from './store.js'
export type { DashboardSnapshot, SessionView, TrafficState } from './contracts.js'
