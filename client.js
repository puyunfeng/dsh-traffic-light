/**
 * Browser half of dsh-traffic-light: the floating light's transparency control.
 *
 * One surface, following the local dsh-desensitize pattern: `plugins.row.config`
 * keyed `<package>#<row id>` is the Configure page opened from the bundle row's
 * title in the Plugins panel. The page hands the entry its settings form
 * (`{ state, mutate }`), and the Host field is volatile, so a saved value
 * applies without a plugin reload.
 */
window.__ModuleLoader__.load({
  id: 'dsh-traffic-light',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const REPORT_URL = '/dsh-traffic-light/api/debug'
    const report = (event, detail) => {
      try {
        void fetch(REPORT_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'client:' + event, detail, href: location.href }),
        }).catch(() => {})
      } catch {
        // Diagnostics never break the page.
      }
    }
    report('factory')

    const LOCALE_NS = 'settings.trafficLight'
    const ROW_KEY = 'dsh-traffic-light#dsh-traffic-light'
    const MIN_OPACITY = 0.2
    const MAX_OPACITY = 1

    const zh = {
      title: '悬浮灯透明度',
      hint: '调整桌面悬浮灯的不透明度；保存后几秒内生效，不需要重启。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      loading: '正在读取插件配置…',
      unavailable: '该插件当前没有可编辑的配置。',
      readOnly: '当前 profile 的配置是只读的。',
      refused: '部署拒绝了该值，请重试。',
      failed: '保存失败，请稍后再试。',
      summary: '配置桌面悬浮灯的透明度',
    }

    const en = {
      title: 'Floating light opacity',
      hint: 'Adjust how opaque the desktop floating light is. Saves apply within seconds, no restart needed.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      loading: 'Reading plugin config…',
      unavailable: 'This plugin exposes no editable config right now.',
      readOnly: 'This profile stores plugin config read-only.',
      refused: 'The deployment refused the value. Try again.',
      failed: 'Save failed. Try again later.',
      summary: 'Configure the desktop floating light opacity',
    }

    const styles = {
      page: {
        display: 'flex', flexDirection: 'column', gap: '8px',
        padding: '12px 14px', borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.32))',
        background: 'var(--dsw-alias-bg-layer-2, transparent)',
      },
      title: { margin: 0, fontSize: '13px', fontWeight: 600 },
      hint: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, inherit)' },
      row: { display: 'flex', alignItems: 'center', gap: '12px' },
      range: { flex: '1 1 auto', minWidth: '120px', accentColor: 'var(--dsw-alias-button-primary-fill, #5b7cfa)' },
      value: {
        minWidth: '52px', textAlign: 'right', fontSize: '13px',
        fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-secondary, inherit)',
      },
      note: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, inherit)' },
      error: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-state-error-primary, #d64545)' },
      ok: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-state-success-primary, #2f9e63)' },
      actions: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      primary: {
        border: 0, borderRadius: '8px', padding: '7px 14px', fontSize: '13px',
        cursor: 'pointer', background: 'var(--dsw-alias-button-primary-fill, #5b7cfa)',
        color: 'var(--dsw-alias-label-primary-foreground, #fff)',
      },
    }

    const clamp = value => {
      const number = typeof value === 'number' && Number.isFinite(value) ? value : MAX_OPACITY
      return Math.min(MAX_OPACITY, Math.max(MIN_OPACITY, Math.round(number * 100) / 100))
    }
    const percent = value => Math.round(value * 100) + '%'
    const fromValue = value => clamp(
      value !== null && typeof value === 'object' && typeof value.opacity === 'number'
        ? value.opacity
        : undefined,
    )

    /** The slider; reads no service so both surfaces can share it. */
    function OpacityEditor(props) {
      const { t, value, writable, revision, onSave } = props
      const [draft, setDraft] = React.useState(value)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)

      React.useEffect(() => {
        setDraft(value)
        setNotice(null)
      }, [value, revision])

      const changed = Math.abs(draft - value) > 0.001
      const disabled = writable === false || busy

      const save = async () => {
        if (busy || writable === false || !changed) return
        setBusy(true)
        setNotice(null)
        try {
          const accepted = await onSave(draft)
          setNotice(accepted ? 'saved' : 'refused')
        } catch (error) {
          console.warn('[dsh-traffic-light] opacity save failed', error)
          setNotice('failed')
        } finally {
          setBusy(false)
        }
      }

      return h(React.Fragment, null,
        h('div', { style: styles.row },
          h('input', {
            type: 'range', min: MIN_OPACITY, max: MAX_OPACITY, step: 0.05,
            value: draft, disabled,
            style: styles.range,
            'aria-label': t('title'),
            'aria-valuetext': percent(draft),
            onChange: event => {
              setDraft(clamp(Number(event.target.value)))
              setNotice(null)
            },
          }),
          h('span', { style: styles.value }, percent(draft)),
        ),
        h('p', { style: styles.hint }, t('hint')),
        h('div', { style: styles.actions },
          h('button', {
            type: 'button',
            style: disabled || !changed ? { ...styles.primary, opacity: 0.5, cursor: 'default' } : styles.primary,
            disabled: disabled || !changed,
            onClick: () => { void save() },
          }, busy ? t('saving') : t('save')),
          notice === null
            ? null
            : h('p', { role: 'status', style: notice === 'saved' ? styles.ok : styles.error }, t(notice)),
          writable === false ? h('p', { style: styles.note }, t('readOnly')) : null,
        ),
      )
    }

    /** Row Configure page: the Plugins page passes the Host settings form. */
    function RowConfig(props) {
      const { t, form } = props
      report('row-render', { view: props.view, status: form && form.state && form.state.status })
      if (props.view === 'summary') return h('span', null, t('summary'))
      if (form === undefined) return h('p', { style: styles.note }, t('unavailable'))
      const state = form.state
      if (state.status === 'loading') return h('p', { style: styles.note }, t('loading'))
      if (state.status === 'unavailable') return h('p', { style: styles.note }, t('unavailable'))
      return h('div', { style: styles.page, 'data-dsh-traffic-light-config': '' },
        h('h3', { style: styles.title }, t('title')),
        h(OpacityEditor, {
          t,
          value: fromValue(state.value),
          writable: state.writable,
          revision: state.revision,
          onSave: value => form.mutate([{ op: 'set', path: ['opacity'], value }], state.revision),
        }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        report('apply')
        try {
          ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'dsh-traffic-light: dictionaries')

          ctx.slots.inject('plugins.row.config', () => {
            report('row-slot-ready')
            return ctx.slots.register({
              name: 'plugins.row.config',
              key: ROW_KEY,
              locale: LOCALE_NS,
            }, RowConfig)
          })
        } catch (error) {
          report('register-failed', String(error))
        }
      },
    }
  },
})
