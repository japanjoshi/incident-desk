import { beforeEach, describe, expect, it } from 'vitest'
import { Store, type Page } from '../src/server/store.ts'
import { createApp } from '../src/server/app.ts'
import { uptimeFor, shiftAt, componentStatus } from '../src/server/domain.ts'
import type { AlertPayload } from '../src/shared/types.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const T0 = Date.UTC(2026, 10, 2, 9) // a Monday, 09:00 UTC

let t = T0
let pages: Page[] = []
let store: Store

function setup() {
  t = T0
  pages = []
  store = new Store(':memory:', { now: () => t, onPage: (p) => pages.push(p) })
  store.addComponent({ id: 'api', name: 'API', group: 'Core' })
  store.addComponent({ id: 'web', name: 'Web', group: 'Core' })
  for (const id of ['ana', 'tom', 'lea']) store.addResponder({ id, name: id, email: `${id}@x.test` })
  store.addResponder({ id: 'boss', name: 'boss', email: 'boss@x.test' })
  store.setRotation({
    id: 'r',
    name: 'Primary',
    startsAt: T0,
    shiftHours: 24,
    memberIds: ['ana', 'tom', 'lea'],
    escalation: [
      { target: { type: 'primary' }, afterMinutes: 0 },
      { target: { type: 'secondary' }, afterMinutes: 5 },
      { target: { type: 'responder', responderId: 'boss' }, afterMinutes: 15 },
    ],
  })
}

const failing = (extra: Partial<AlertPayload> = {}): AlertPayload => ({
  fingerprint: 'check:api',
  status: 'failing',
  title: 'API check failing',
  source: 'checkly',
  componentId: 'api',
  ...extra,
})

beforeEach(setup)

describe('alert intake', () => {
  it('opens one incident per fingerprint and dedupes repeats', () => {
    const first = store.ingestAlert(failing())
    t += MIN
    const second = store.ingestAlert(failing())
    t += MIN
    const third = store.ingestAlert(failing())

    expect(first.decision.action).toBe('open')
    expect(second.decision.action).toBe('append')
    expect(third.incident!.id).toBe(first.incident!.id)
    expect(third.incident!.alertCount).toBe(3)
    expect(store.listIncidents({ open: true })).toHaveLength(1)
  })

  it('maps severity to component impact', () => {
    store.ingestAlert(failing({ severity: 'sev1' }))
    expect(store.components().find((c) => c.id === 'api')!.status).toBe('major_outage')
  })

  it('moves to monitoring on recovery instead of auto-resolving', () => {
    const { incident } = store.ingestAlert(failing())
    t += 10 * MIN
    const r = store.ingestAlert(failing({ status: 'recovered' }))
    expect(r.decision.action).toBe('recover')
    expect(r.incident!.status).toBe('monitoring')
    expect(r.incident!.resolvedAt).toBeNull()
    expect(r.incident!.mitigatedAt).toBe(T0 + 10 * MIN)
    // mitigated incidents no longer mark the component as down
    expect(store.components().find((c) => c.id === 'api')!.status).toBe('operational')
    expect(store.getIncident(incident!.id).timeline.some((e) => e.kind === 'recovered')).toBe(true)
  })

  it('reopens a flapping incident and restarts paging from that moment', () => {
    const { incident } = store.ingestAlert(failing())
    store.acknowledge(incident!.id, 'ana')
    t += 10 * MIN
    store.ingestAlert(failing({ status: 'recovered' }))
    t += 60 * MIN
    pages = []
    const r = store.ingestAlert(failing())

    expect(r.decision.action).toBe('reopen')
    expect(r.incident!.status).toBe('investigating')
    expect(r.incident!.acknowledgedAt).toBeNull()
    expect(r.incident!.mitigatedAt).toBeNull()
    // only the primary is paged now, not every level that was "overdue" since the original open
    expect(pages.map((p) => p.level)).toEqual([0])
    t += 5 * MIN
    expect(store.runEscalations().map((p) => p.level)).toEqual([1])
  })

  it('ignores a recovery with nothing open', () => {
    expect(store.ingestAlert(failing({ status: 'recovered' })).decision.action).toBe('ignore')
  })

  it('opens a fresh incident for the same fingerprint once the old one is resolved', () => {
    const { incident } = store.ingestAlert(failing())
    store.postUpdate(incident!.id, { status: 'resolved', message: 'fixed', author: 'ana' })
    const again = store.ingestAlert(failing())
    expect(again.decision.action).toBe('open')
    expect(again.incident!.id).not.toBe(incident!.id)
  })
})

describe('escalation', () => {
  it('pages primary at once, then secondary, then the manager while unacknowledged', () => {
    store.ingestAlert(failing())
    expect(pages.map((p) => p.responder.id)).toEqual(['ana'])
    t += 4 * MIN
    expect(store.runEscalations()).toEqual([])
    t += 1 * MIN
    expect(store.runEscalations().map((p) => p.responder.id)).toEqual(['tom'])
    t += 10 * MIN
    expect(store.runEscalations().map((p) => p.responder.id)).toEqual(['boss'])
    t += 60 * MIN
    expect(store.runEscalations()).toEqual([]) // nobody is paged twice
  })

  it('stops paging once someone acknowledges', () => {
    const { incident } = store.ingestAlert(failing())
    t += 2 * MIN
    store.acknowledge(incident!.id, 'ana')
    t += 30 * MIN
    expect(store.runEscalations()).toEqual([])
  })

  it('fires every overdue level at once if the ticker was down', () => {
    store.ingestAlert(failing())
    pages = []
    t += 20 * MIN
    expect(store.runEscalations().map((p) => p.level)).toEqual([1, 2])
  })
})

describe('on-call rotation', () => {
  it('hands over every shift and wraps around', () => {
    const rotation = store.rotation()
    const people = store.responders()
    const names = [0, 1, 2, 3].map((d) => shiftAt(rotation, people, T0 + d * DAY + MIN).primary.id)
    expect(names).toEqual(['ana', 'tom', 'lea', 'ana'])
    expect(shiftAt(rotation, people, T0 + MIN).secondary.id).toBe('tom')
  })

  it('works for times before the rotation start', () => {
    const s = shiftAt(store.rotation(), store.responders(), T0 - MIN)
    expect(s.primary.id).toBe('lea')
  })
})

describe('incident lifecycle', () => {
  it('rejects updates to resolved incidents', () => {
    const inc = store.createIncident({ title: 'Manual', severity: 'sev3', author: 'ana' })
    store.postUpdate(inc.id, { status: 'resolved', message: 'done', author: 'ana' })
    expect(() => store.postUpdate(inc.id, { message: 'again', author: 'ana' })).toThrow(/resolved/)
  })

  it('rejects unknown components without writing a half-created incident', () => {
    expect(() =>
      store.createIncident({ title: 'Bad', severity: 'sev3', author: 'ana', affected: [{ componentId: 'nope', impact: 'degraded' }] }),
    ).toThrow(/unknown component/)
    expect(store.listIncidents()).toHaveLength(0)
  })

  it('keeps the first mitigation time when moving from monitoring to resolved', () => {
    const inc = store.createIncident({ title: 'x', severity: 'sev2', author: 'ana' })
    t += 10 * MIN
    store.postUpdate(inc.id, { status: 'monitoring', message: 'fix out', author: 'ana' })
    t += 30 * MIN
    const done = store.postUpdate(inc.id, { status: 'resolved', message: 'ok', author: 'ana' })
    expect(done.mitigatedAt).toBe(T0 + 10 * MIN)
    expect(done.resolvedAt).toBe(T0 + 40 * MIN)
  })
})

describe('uptime', () => {
  it('counts major outages fully and partial outages at 30%', () => {
    const now = T0 + 10 * DAY
    const base = {
      title: '', severity: 'sev1' as const, status: 'resolved' as const, source: 'x', fingerprint: null, alertCount: 0,
      acknowledgedAt: null, acknowledgedBy: null, resolvedAt: null, escalationLevel: 0, pagingStartedAt: 0,
    }
    const incidents = [
      { ...base, id: 1, createdAt: T0 + DAY, mitigatedAt: T0 + DAY + 100 * MIN, affected: [{ componentId: 'api', impact: 'major_outage' as const }] },
      { ...base, id: 2, createdAt: T0 + 2 * DAY, mitigatedAt: T0 + 2 * DAY + 100 * MIN, affected: [{ componentId: 'api', impact: 'partial_outage' as const }] },
    ]
    const u = uptimeFor('api', incidents, 10, now)
    const total = (now - (Math.floor(now / DAY) * DAY - 9 * DAY)) / MIN
    expect(u.uptimePercent).toBeCloseTo(Math.floor(100 * (1 - 130 / total) * 100) / 100, 2)
    expect(u.days.filter((d) => d.impact !== 'operational').map((d) => d.downtimeMinutes)).toEqual([100, 100])
  })

  it('splits an outage that crosses midnight across both days', () => {
    const start = Date.UTC(2026, 10, 5, 23, 30)
    const inc = {
      id: 1, title: '', severity: 'sev1' as const, status: 'resolved' as const, source: 'x', fingerprint: null, alertCount: 0,
      createdAt: start, acknowledgedAt: null, acknowledgedBy: null, mitigatedAt: start + 60 * MIN, resolvedAt: null,
      escalationLevel: 0, pagingStartedAt: start, affected: [{ componentId: 'api', impact: 'major_outage' as const }],
    }
    const u = uptimeFor('api', [inc], 3, Date.UTC(2026, 10, 7, 12))
    expect(u.days.map((d) => d.downtimeMinutes)).toEqual([30, 30, 0])
  })

  it('ignores incidents on other components', () => {
    store.ingestAlert(failing({ componentId: 'web', severity: 'sev1' }))
    expect(componentStatus('api', store.listIncidents())).toBe('operational')
  })
})

describe('public status API', () => {
  async function getStatus() {
    const server = createApp(store, { now: () => t }).listen(0)
    const port = (server.address() as { port: number }).port
    try {
      return await (await fetch(`http://localhost:${port}/api/status`)).json()
    } finally {
      server.close()
    }
  }

  it('hides alert-born incidents until someone posts a public update', async () => {
    const { incident } = store.ingestAlert(failing({ severity: 'sev1' }))
    let status = await getStatus()
    expect(status.active).toHaveLength(0)
    expect(status.components.find((c: { id: string }) => c.id === 'api').status).toBe('operational')

    store.postUpdate(incident!.id, { status: 'identified', message: 'We found the cause.', author: 'ana' })
    status = await getStatus()
    expect(status.active).toHaveLength(1)
    expect(status.components.find((c: { id: string }) => c.id === 'api').status).toBe('major_outage')
    // internal entries (alerts, pages) never leak
    expect(status.active[0].updates.map((u: { message: string }) => u.message)).toEqual(['[identified] We found the cause.'])
  })

  it('requires the alert token when one is configured', async () => {
    const server = createApp(store, { now: () => t, alertToken: 's3cret' }).listen(0)
    const port = (server.address() as { port: number }).port
    const post = (auth?: string) =>
      fetch(`http://localhost:${port}/api/alerts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify(failing()),
      })
    try {
      expect((await post()).status).toBe(401)
      expect((await post('Bearer s3cret')).status).toBe(201)
    } finally {
      server.close()
    }
  })
})
