import { beforeEach, describe, expect, it } from 'vitest'
import { Store, type Page } from '../src/server/store.ts'
import { createTriageRunner } from '../src/server/agent.ts'
import { heuristicTriage, triage, type ClaudeClient } from '../src/server/triage.ts'
import { postmortemDraft, signalReport } from '../src/server/insights.ts'
import type { AlertPayload } from '../src/shared/types.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const T0 = Date.UTC(2026, 10, 2, 9)

let t = T0
let pages: Page[] = []
let store: Store

beforeEach(() => {
  t = T0
  pages = []
  store = new Store(':memory:', { now: () => t, onPage: (p) => pages.push(p) })
  store.addComponent({ id: 'api', name: 'API', group: 'Core' })
  store.addComponent({ id: 'web', name: 'Web', group: 'Core' })
  for (const id of ['ana', 'tom', 'lea']) store.addResponder({ id, name: id, email: `${id}@x.test` })
  store.setRotation({
    id: 'r', name: 'Primary', startsAt: T0, shiftHours: 24, memberIds: ['ana', 'tom', 'lea'],
    escalation: [
      { target: { type: 'primary' }, afterMinutes: 0 },
      { target: { type: 'secondary' }, afterMinutes: 5 },
    ],
  })
})

const alert = (extra: Partial<AlertPayload> = {}): AlertPayload => ({
  fingerprint: 'check:api', status: 'failing', title: 'API check failing', source: 'checkly', componentId: 'api', ...extra,
})

/** A past incident on the API check, identified and resolved, `daysAgo` before T0. */
function pastIncident(daysAgo: number, cause: string) {
  t = T0 - daysAgo * DAY
  const { incident } = store.ingestAlert(alert())
  store.postUpdate(incident!.id, { status: 'identified', message: cause, author: 'ana' })
  t += 30 * MIN
  store.postUpdate(incident!.id, { status: 'resolved', message: 'Fixed.', author: 'ana' })
  t = T0
  return incident!.id
}

const resolvedHistory = () => store.allWithTimelines().filter((i) => i.status === 'resolved')

describe('triage agent', () => {
  it('finds the same check in history and points at what fixed it', () => {
    const past = pastIncident(10, 'Connection pool exhausted after a config push. Rolled back.')
    const { incident } = store.ingestAlert(alert({ severity: 'sev1' }))
    const note = heuristicTriage(store.getIncident(incident!.id), resolvedHistory(), store.components(), t)

    expect(note.similar[0]).toMatchObject({ id: past, daysAgo: 10, whatFixedIt: 'Connection pool exhausted after a config push. Rolled back.' })
    expect(note.likelyCause).toContain(`#${past}`)
    expect(note.nextSteps.join(' ')).toMatch(/Acknowledge/)
    expect(note.nextSteps.join(' ')).toMatch(/status page update/)
    expect(note.suggestedPublicUpdate).toBe("We're investigating an outage affecting API. We'll post another update within 30 minutes.")
  })

  it('suggests a higher severity when the impact is worse than declared', () => {
    const inc = store.createIncident({ title: 'Down', severity: 'sev3', author: 'ana', affected: [{ componentId: 'web', impact: 'major_outage' }] })
    expect(heuristicTriage(inc, [], store.components(), t).suggestedSeverity).toBe('sev1')
  })

  it('calls out flapping checks', () => {
    const { incident } = store.ingestAlert(alert())
    store.ingestAlert(alert({ status: 'recovered' }))
    store.ingestAlert(alert())
    const note = heuristicTriage(store.getIncident(incident!.id), [], store.components(), t)
    expect(note.likelyCause).toMatch(/flapping/)
  })

  it('never publishes: its timeline entry is internal and status is unchanged', async () => {
    const run = createTriageRunner(store, { engine: 'heuristic', now: () => t })
    const { incident } = store.ingestAlert(alert())
    await run(incident!.id)
    const after = store.getIncident(incident!.id)
    const entry = after.timeline.find((e) => e.kind === 'triage')!
    expect(entry.public).toBe(false)
    expect(after.status).toBe('investigating')
    expect(after.acknowledgedAt).toBeNull()
    expect(store.latestTriage(incident!.id)?.engine).toBe('heuristic')
  })

  it('uses Claude output when it works', async () => {
    const client = {
      beta: {
        messages: {
          parse: async () => ({
            stop_reason: 'end_turn',
            parsed_output: {
              summary: 'API returning 503s.',
              likelyCause: null,
              suggestedSeverity: 'sev1',
              suggestedPublicUpdate: 'Some API requests are failing.',
              nextSteps: ['a', 'b', 'c', 'd', 'e', 'f'],
            },
          }),
        },
      },
    } as unknown as ClaudeClient
    const { incident } = store.ingestAlert(alert())
    const note = await triage({ engine: 'claude', client }, store.getIncident(incident!.id), [], store.components(), 'briefing', t)
    expect(note.engine).toBe('claude')
    expect(note.summary).toBe('API returning 503s.')
    expect(note.nextSteps).toHaveLength(5)
  })

  it('falls back to the built-in analysis when Claude fails or refuses', async () => {
    const failing = { beta: { messages: { parse: async () => { throw new Error('timeout') } } } } as unknown as ClaudeClient
    const refusing = { beta: { messages: { parse: async () => ({ stop_reason: 'refusal', parsed_output: null }) } } } as unknown as ClaudeClient
    const { incident } = store.ingestAlert(alert())
    const inc = store.getIncident(incident!.id)
    for (const client of [failing, refusing]) {
      const note = await triage({ engine: 'claude', client }, inc, [], store.components(), 'briefing', t)
      expect(note.engine).toBe('heuristic')
      expect(note.fallbackReason).toMatch(/Claude triage unavailable/)
    }
  })

  it('runs triage automatically when an incident opens, after paging', async () => {
    const order: string[] = []
    let run: (id: number) => Promise<unknown> = async () => {}
    const s = new Store(':memory:', {
      now: () => t,
      onPage: () => order.push('page'),
      onOpened: (id) => { order.push('triage'); void run(id) },
    })
    s.addComponent({ id: 'api', name: 'API', group: 'Core' })
    s.addResponder({ id: 'ana', name: 'ana', email: 'a@x.test' })
    s.setRotation({ id: 'r', name: 'P', startsAt: T0, shiftHours: 24, memberIds: ['ana'], escalation: [{ target: { type: 'primary' }, afterMinutes: 0 }] })
    run = createTriageRunner(s, { engine: 'heuristic', now: () => t })
    const { incident } = s.ingestAlert(alert())
    await new Promise((r) => setTimeout(r, 0))
    expect(order).toEqual(['page', 'triage'])
    expect(s.latestTriage(incident!.id)).not.toBeNull()
  })
})

describe('postmortem draft', () => {
  it('fills in metrics, observations and the timeline', () => {
    const { incident } = store.ingestAlert(alert({ severity: 'sev1' }))
    const id = incident!.id
    t += 8 * MIN
    store.runEscalations() // secondary paged: no ack after 5 min
    store.acknowledge(id, 'tom')
    t += 12 * MIN
    store.postUpdate(id, { status: 'identified', message: 'Bad deploy of the API gateway.', author: 'tom' })
    t += 10 * MIN
    store.postUpdate(id, { status: 'monitoring', message: 'Rolled back.', author: 'tom' })
    t += 30 * MIN
    store.postUpdate(id, { status: 'resolved', message: 'Rollback held; added a canary step.', author: 'tom' })

    const md = postmortemDraft(store.getIncident(id), store.components())
    expect(md).toContain('# Postmortem: API check failing')
    expect(md).toContain('| Time to acknowledge | 8 min |')
    expect(md).toContain('| Time to mitigate | 30 min |')
    expect(md).toContain('| Time to resolve | 60 min |')
    expect(md).toContain('Bad deploy of the API gateway.')
    expect(md).toContain('Rollback held; added a canary step.')
    expect(md).toMatch(/Acknowledged in 8 min \(target: 5 min\)/)
    expect(md).toMatch(/Paging escalated past the primary \(2 pages sent\)/)
    expect(md).toMatch(/First customer update 20 min after.*\(target: 15 min\)/)
  })
})

describe('alert quality report', () => {
  function selfRecovering(daysAgo: number, fingerprint: string, flap = false) {
    t = T0 - daysAgo * DAY
    const { incident } = store.ingestAlert(alert({ fingerprint }))
    t += 3 * MIN
    store.ingestAlert(alert({ fingerprint, status: 'recovered' }))
    if (flap) {
      t += MIN
      store.ingestAlert(alert({ fingerprint }))
      t += MIN
      store.ingestAlert(alert({ fingerprint, status: 'recovered' }))
    }
    t += 10 * MIN
    store.postUpdate(incident!.id, { status: 'resolved', message: 'blip', author: 'ana', public: false })
    t = T0
  }

  it('flags checks that page people for nothing', () => {
    for (const d of [3, 6, 9]) selfRecovering(d, 'check:noisy')
    selfRecovering(4, 'check:flappy', true)
    selfRecovering(8, 'check:flappy', true)
    pastIncident(5, 'Real outage.') // check:api led to a real, communicated incident

    const rows = signalReport(store.allWithTimelines(), 30, T0)
    const by = Object.fromEntries(rows.map((r) => [r.fingerprint, r]))
    expect(by['check:flappy']).toMatchObject({ verdict: 'flapping', flaps: 2, incidents: 2 })
    expect(by['check:noisy']).toMatchObject({ verdict: 'noisy', selfResolved: 3, incidents: 3 })
    expect(by['check:api']!.verdict).toBe('healthy')
    expect(rows.map((r) => r.verdict)).toEqual(['flapping', 'noisy', 'healthy'])
  })

  it('ignores incidents outside the window', () => {
    for (const d of [40, 45, 50]) selfRecovering(d, 'check:old')
    expect(signalReport(store.allWithTimelines(), 30, T0)).toEqual([])
  })
})

describe('on-call overrides', () => {
  it('pages the person covering instead of the scheduled primary', () => {
    store.addOverride({ responderId: 'lea', start: T0, end: T0 + 2 * 60 * MIN, reason: 'Ana at the dentist' })
    store.ingestAlert(alert())
    expect(pages.map((p) => p.responder.id)).toEqual(['lea'])
    expect(store.shiftAt(t).override?.coveringFor.id).toBe('ana')
  })

  it('swaps primary and secondary when the secondary covers, so nobody is paged twice', () => {
    store.addOverride({ responderId: 'tom', start: T0, end: T0 + 60 * MIN })
    const s = store.shiftAt(T0 + MIN)
    expect([s.primary.id, s.secondary.id]).toEqual(['tom', 'ana'])
  })

  it('stops applying when the override ends', () => {
    store.addOverride({ responderId: 'lea', start: T0, end: T0 + 60 * MIN })
    expect(store.shiftAt(T0 + 61 * MIN).primary.id).toBe('ana')
  })

  it('rejects bad overrides', () => {
    expect(() => store.addOverride({ responderId: 'nobody', start: T0, end: T0 + MIN })).toThrow(/unknown responder/)
    expect(() => store.addOverride({ responderId: 'lea', start: T0, end: T0 })).toThrow(/end after/)
    expect(() => store.addOverride({ responderId: 'lea', start: T0 - 2 * DAY, end: T0 - DAY })).toThrow(/past/)
    expect(() => store.addOverride({ responderId: 'lea', start: T0, end: T0 + 15 * DAY })).toThrow(/14 days/)
  })
})
