(() => {
  'use strict'

  const SETTINGS_REFRESH_INTERVAL_MS = 1_000

  const script = document.currentScript
  // The Desktop shell loads this file from its structured boot rows, which
  // carry no data attribute; the script URL itself names the plugin prefix.
  const basePath = (script instanceof HTMLScriptElement
    ? script.dataset.dshTrafficLightBase
    : undefined) ?? basePathFromScript(script)
  if (basePath === undefined) return

  function basePathFromScript(element) {
    if (!(element instanceof HTMLScriptElement)) return undefined
    try {
      const { pathname } = new URL(element.src)
      const suffix = '/workspace-switch.js'
      if (!pathname.endsWith(suffix)) return undefined
      const base = pathname.slice(0, -suffix.length)
      return base.length > 0 ? base : undefined
    } catch {
      return undefined
    }
  }

  const sessionRowSelector = '[role="treeitem"][class*="_sessionRow"]'
  const state = {
    groups: [],
    flatSessions: [],
    sessionsById: new Map(),
    busyIds: new Set(),
    activeMenuSessionId: undefined,
    locale: resolveLocale(),
    scheduled: false,
  }

  const SESSION_ROW_KEY_PREFIX = 'session:'

  const reportedAt = new Map()

  /** Throttled page-side diagnostics; failures are ignored by design. */
  function report(event, detail) {
    const now = Date.now()
    const key = `${event}:${JSON.stringify(detail ?? null)}`
    if (now - (reportedAt.get(key) ?? 0) < 2_000) return
    reportedAt.set(key, now)
    try {
      void fetch(`${basePath}/api/debug`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, detail, href: location.href, base: basePath }),
      }).catch(() => {})
    } catch {
      // Diagnostics never affect the UI.
    }
  }

  window.addEventListener('error', event => {
    report('window-error', {
      message: event.message,
      file: event.filename,
      line: event.lineno,
      column: event.colno,
    })
  })
  window.addEventListener('unhandledrejection', event => {
    report('unhandled-rejection', { reason: String(event.reason) })
  })

  report('boot', {
    rows: document.querySelectorAll(sessionRowSelector).length,
    currentScript: script instanceof HTMLScriptElement,
  })

  function resolveLocale(preference) {
    if (preference === 'zh' || preference === 'en') return preference
    const tags = [
      ...(Array.isArray(navigator.languages) ? navigator.languages : []),
      navigator.language,
    ]
    for (const tag of tags) {
      if (typeof tag !== 'string') continue
      const primary = tag.toLowerCase().split('-')[0]
      if (primary === 'zh' || primary === 'en') return primary
    }
    return 'zh'
  }

  function menuLabels() {
    if (state.locale === 'en') {
      return {
        enable: 'Enable Traffic Light',
        disable: 'Disable Traffic Light',
        enableAria: 'Enable floating traffic light',
        disableAria: 'Disable floating traffic light',
        enableTitle: 'Enable the floating traffic light for this session',
        disableTitle: 'Disable the floating traffic light for this session',
        preparing: 'Preparing Traffic Light…',
        preparingAria: 'Preparing floating traffic light',
        preparingTitle: 'Preparing the desktop traffic-light runtime',
        error: 'Could not update the traffic light. Please try again.',
      }
    }
    return {
      enable: '开启红绿灯',
      disable: '关闭红绿灯',
      enableAria: '开启悬浮灯',
      disableAria: '关闭悬浮灯',
      enableTitle: '开启当前 Session 悬浮灯',
      disableTitle: '关闭当前 Session 悬浮灯',
      preparing: '正在准备红绿灯…',
      preparingAria: '正在准备悬浮灯',
      preparingTitle: '正在准备桌面红绿灯运行组件',
      error: '红绿灯设置失败，请重试',
    }
  }

  function syncRows() {
    if (isSearchingSessions()) {
      removeAllButtons()
      clearRowMarkers()
      return
    }

    // DSH 0.2 stamps every Session row with `data-row-key="session:<id>"`.
    // Reading the id from the row itself keeps the mapping exact even when the
    // browser reorders, pins, or filters rows independently of the Host order.
    for (const row of document.querySelectorAll(sessionRowSelector)) {
      if (!(row instanceof HTMLElement)) continue
      const sessionId = rowSessionId(row)
      renderSessionRow(row, sessionId === undefined ? undefined : state.sessionsById.get(sessionId))
    }
    clearRowMarkers()
  }

  function isSearchingSessions() {
    const searchInput = document.querySelector(
      'input[placeholder*="搜索"], input[placeholder*="Search"], input[placeholder*="search"]',
    )
    return searchInput instanceof HTMLInputElement && searchInput.value.trim().length > 0
  }

  function rowSessionId(row) {
    const key = row.dataset.rowKey
    if (typeof key !== 'string' || !key.startsWith(SESSION_ROW_KEY_PREFIX)) return undefined
    const id = key.slice(SESSION_ROW_KEY_PREFIX.length)
    return id.length > 0 ? id : undefined
  }

  function renderSessionRow(row, session) {
    const existing = row.querySelector(':scope > .dsh-traffic-toggle')
    existing?.remove()
    if (session === undefined || !session.visible) {
      delete row.dataset.dshTrafficSessionId
      return
    }
    if (row.dataset.dshTrafficSessionId !== session.id) {
      row.dataset.dshTrafficSessionId = session.id
    }
  }

  /** Drop the menu context of a row that no longer carries a traffic-light id. */
  function clearRowMarkers() {
    for (const row of document.querySelectorAll(sessionRowSelector)) {
      if (!(row instanceof HTMLElement)) continue
      if (row.dataset.dshTrafficSessionId !== undefined && state.sessionsById.get(row.dataset.dshTrafficSessionId) === undefined) {
        delete row.dataset.dshTrafficSessionId
      }
    }
  }

  function removeAllButtons() {
    document.querySelectorAll('.dsh-traffic-toggle').forEach(button => button.remove())
  }

  function injectMenuItems() {
    const sessionId = state.activeMenuSessionId
    if (sessionId === undefined) return
    const session = allSessions().find(item => item.id === sessionId)
    if (session === undefined) {
      report('menu-miss-session', { sessionId, known: state.sessionsById.size })
      return
    }
    const menus = openSessionMenus()
    if (menus.length === 0) {
      report('menu-miss-menu', {
        sessionId,
        roleMenus: document.querySelectorAll('[role="menu"]').length,
        classMenus: document.querySelectorAll('[class*="_menu"]').length,
      })
      return
    }

    const busy = state.busyIds.has(session.id)
    const signature = `${session.id}:${String(session.enabled)}:${String(busy)}:${state.locale}`
    for (const menu of openSessionMenus()) {
      const existing = menu.querySelector('.dsh-traffic-menu-item')
      if (existing instanceof HTMLElement && existing.dataset.dshTrafficSignature === signature) continue
      const item = existing instanceof HTMLElement ? existing : createMenuItem(menu)
      renderMenuItem(item, session)
      // Re-rendering mutates the observed DOM; the signature stops that
      // mutation from scheduling an endless sync/inject cycle.
      item.dataset.dshTrafficSignature = signature
      report('menu-injected', { sessionId: session.id })
    }
  }

  function openSessionMenus() {
    const candidates = document.querySelectorAll(
      '[role="menu"], [class*="_menuContent"], [class*="_menu"]',
    )
    return [...candidates].filter(element => (
      element instanceof HTMLElement
      && isVisible(element)
      && isSessionActionMenu(element)
    ))
  }

  function isVisible(element) {
    const style = window.getComputedStyle(element)
    const rect = element.getBoundingClientRect()
    return style.display !== 'none'
      && style.visibility !== 'hidden'
      && rect.width > 0
      && rect.height > 0
  }

  function isSessionActionMenu(element) {
    const text = element.textContent ?? ''
    return /重命名|分叉|归档|Rename|Branch|Archive/.test(text)
  }

  function createMenuItem(menu) {
    const template = [...menu.querySelectorAll('[role="menuitem"], button')]
      .find(element => !element.classList.contains('dsh-traffic-menu-item'))
    // Keep the official menu item's complete DOM/class structure.  DSH owns
    // its typography, spacing, hover state and corner radius; rebuilding the
    // contents from scratch makes the plugin item visibly drift from it.
    const item = template instanceof HTMLElement
      ? template.cloneNode(true)
      : document.createElement('button')
    if (!(template instanceof HTMLElement)) item.dataset.dshTrafficFallback = 'true'
    if (item instanceof HTMLButtonElement) item.type = 'button'
    item.classList.add('dsh-traffic-menu-item')
    item.setAttribute('role', 'menuitem')
    item.addEventListener('pointerdown', event => { event.stopPropagation() })
    item.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      const sessionId = item.dataset.sessionId
      if (sessionId !== undefined) void toggleSession(sessionId, item)
    })

    stripClonedDecorations(item)
    replaceTemplateIcon(item)
    setMenuLabel(item, '')
    menu.append(item)
    return item
  }

  /**
   * A cloned official item carries decorations that belong to the action it
   * was copied from: a keyboard shortcut, a checked mark, or aria metadata.
   * Keeping them would label the traffic-light action with another action's
   * shortcut, so drop them before the label is rewritten.
   */
  function stripClonedDecorations(item) {
    for (const element of item.querySelectorAll('[class*="_shortcut"], [class*="_check"]')) {
      element.remove()
    }
    for (const attribute of ['aria-keyshortcuts', 'aria-current', 'aria-haspopup', 'aria-disabled', 'disabled']) {
      item.removeAttribute(attribute)
    }
    delete item.dataset.error
  }

  function replaceTemplateIcon(item) {
    const original = item.querySelector('svg, img')
    const icon = createTrafficIcon(original instanceof SVGElement ? original : undefined)
    if (original instanceof Element) original.replaceWith(icon)
    else item.prepend(icon)
  }

  function createTrafficIcon(original) {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    icon.setAttribute('viewBox', '0 0 24 24')
    icon.setAttribute('fill', 'none')
    icon.setAttribute('aria-hidden', 'true')
    if (original !== undefined) {
      for (const attribute of ['class', 'width', 'height', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin']) {
        const value = original.getAttribute(attribute)
        if (value !== null) icon.setAttribute(attribute, value)
      }
    }
    icon.setAttribute('stroke', 'currentColor')
    icon.setAttribute('stroke-width', '1.8')
    icon.setAttribute('stroke-linecap', 'round')
    icon.setAttribute('stroke-linejoin', 'round')

    const body = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
    body.setAttribute('x', '5')
    body.setAttribute('y', '2.5')
    body.setAttribute('width', '14')
    body.setAttribute('height', '19')
    body.setAttribute('rx', '4')
    icon.append(body)
    for (const y of ['7', '12', '17']) {
      const lamp = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
      lamp.setAttribute('cx', '12')
      lamp.setAttribute('cy', y)
      lamp.setAttribute('r', '1.25')
      lamp.setAttribute('fill', 'currentColor')
      lamp.setAttribute('stroke', 'none')
      icon.append(lamp)
    }
    return icon
  }

  function setMenuLabel(item, text) {
    const existing = item.querySelector('.dsh-traffic-menu-item__label')
    if (existing instanceof HTMLElement) {
      if (existing.textContent !== text) existing.textContent = text
      return
    }
    const candidates = [...item.querySelectorAll('*')]
      .filter(element => element.children.length === 0 && (element.textContent ?? '').trim().length > 0)
    const label = candidates.at(-1)
    if (label instanceof HTMLElement) {
      label.classList.add('dsh-traffic-menu-item__label')
      label.textContent = text
      return
    }
    item.append(document.createTextNode(text))
  }

  function renderMenuItem(item, session) {
    const busy = state.busyIds.has(session.id)
    const labels = menuLabels()
    item.dataset.sessionId = session.id
    item.dataset.enabled = String(session.enabled)
    if (item instanceof HTMLButtonElement) item.disabled = busy
    else item.setAttribute('aria-disabled', String(busy))
    item.setAttribute('aria-checked', String(session.enabled))
    item.setAttribute('aria-label', busy
      ? labels.preparingAria
      : (session.enabled ? labels.disableAria : labels.enableAria))
    item.title = busy
      ? labels.preparingTitle
      : (session.enabled ? labels.disableTitle : labels.enableTitle)
    setMenuLabel(item, busy
      ? labels.preparing
      : (session.enabled ? labels.disable : labels.enable))
  }

  async function toggleSession(sessionId, item) {
    const session = sessionForId(sessionId)
    if (session === undefined || state.busyIds.has(session.id)) return

    let didUpdate = false
    state.busyIds.add(session.id)
    injectMenuItems()
    try {
      const response = await fetch(`${basePath}/api/sessions/toggle`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: session.id, enabled: !session.enabled }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      applySnapshot(await response.json())
      didUpdate = true
      refreshClickedMenuItem(item, sessionId)
    } catch (error) {
      item.dataset.error = 'true'
      item.title = menuLabels().error
      window.setTimeout(() => {
        delete item.dataset.error
        injectMenuItems()
      }, 2_000)
      console.warn('[dsh-traffic-light] Session toggle failed', error)
    } finally {
      state.busyIds.delete(session.id)
      if (!didUpdate) {
        if (item instanceof HTMLButtonElement) item.disabled = false
        else item.setAttribute('aria-disabled', 'false')
        return
      }
      refreshClickedMenuItem(item, sessionId)
      injectMenuItems()
    }
  }

  function sessionForId(sessionId) {
    return allSessions().find(candidate => candidate.id === sessionId)
  }

  // The DSH menu remains open for this custom action. Refresh the exact node
  // that was clicked as well as any injected menu item, so its text changes
  // immediately even if DSH reuses or moves the portal while handling click.
  function refreshClickedMenuItem(item, sessionId) {
    const session = sessionForId(sessionId)
    if (session !== undefined) renderMenuItem(item, session)
  }

  function allSessions() {
    return [...state.groups.flatMap(group => group.sessions), ...state.flatSessions]
      .filter((session, index, list) => list.findIndex(item => item.id === session.id) === index)
  }

  function applySnapshot(snapshot) {
    state.groups = Array.isArray(snapshot.groups) ? snapshot.groups : []
    state.flatSessions = Array.isArray(snapshot.flatSessions) ? snapshot.flatSessions : []
    state.sessionsById = new Map(allSessions().map(session => [session.id, session]))
    state.locale = resolveLocale(snapshot.localePreference)
    syncRows()
    injectMenuItems()
  }

  async function refresh() {
    try {
      const response = await fetch(`${basePath}/api/sessions`, {
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      applySnapshot(await response.json())
      report('sessions-ok', { count: state.sessionsById.size })
    } catch (error) {
      report('sessions-failed', { message: String(error) })
      console.warn('[dsh-traffic-light] Session settings unavailable', error)
    }
  }

  function scheduleSync() {
    if (state.scheduled) return
    state.scheduled = true
    window.setTimeout(() => {
      state.scheduled = false
      syncRows()
      injectMenuItems()
    }, 50)
  }

  const observer = new MutationObserver(scheduleSync)
  observer.observe(document.documentElement, { childList: true, subtree: true })
  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : undefined
    const row = target?.closest(sessionRowSelector)
    if (row instanceof HTMLElement) {
      const sessionId = row.dataset.dshTrafficSessionId ?? rowSessionId(row)
      if (sessionId !== undefined) {
        state.activeMenuSessionId = sessionId
        window.setTimeout(injectMenuItems, 0)
      }
      return
    }

    // This listener runs during capture, before the traffic-light item's own
    // click handler. Keep the Session context for that click so the successful
    // toggle response can immediately re-render the still-open menu item.
    const trafficItem = target?.closest('.dsh-traffic-menu-item')
    if (trafficItem instanceof HTMLElement) return

    // Do not let a Workspace menu reuse the last Session id. DSH renders both
    // menus in a portal, so the menu itself is not enough to identify which
    // row opened it; the row click is the authoritative Session context.
    state.activeMenuSessionId = undefined
  }, true)
  // Right-clicks and hover-action buttons also open the Session menu; a click
  // alone misses them, so the row context is captured on pointerdown too.
  document.addEventListener('pointerdown', event => {
    const target = event.target instanceof Element ? event.target : undefined
    const row = target?.closest(sessionRowSelector)
    if (!(row instanceof HTMLElement)) return
    const sessionId = row.dataset.dshTrafficSessionId ?? rowSessionId(row)
    if (sessionId === undefined) return
    state.activeMenuSessionId = sessionId
    window.setTimeout(injectMenuItems, 0)
  }, true)
  window.addEventListener('focus', () => { void refresh() })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh()
  })
  window.setInterval(() => { void refresh() }, SETTINGS_REFRESH_INTERVAL_MS)
  void refresh()
})()
