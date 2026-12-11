import { describe, expect, it } from 'vitest'
import { workspaceSwitchInjections } from './http.js'

describe('workspaceSwitchInjections', () => {
  it('contributes same-origin assets as structured DSH index rows', () => {
    const rows = workspaceSwitchInjections('/dsh-traffic-light')

    expect(rows).toEqual([
      {
        kind: 'html',
        placement: 'head',
        html: '<link rel="stylesheet" href="/dsh-traffic-light/workspace-switch.css" data-dsh-traffic-light-base="/dsh-traffic-light">',
      },
      {
        kind: 'script-src',
        placement: 'head',
        src: '/dsh-traffic-light/workspace-switch.js',
      },
    ])
  })
})
