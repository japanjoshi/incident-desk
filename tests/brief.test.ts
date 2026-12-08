import { beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/server/store.ts'
import { createBriefer, heuristicBrief } from '../src/server/brief.ts'
import type { ClaudeClient } from '../src/server/triage.ts'
import type { AlertPayload } from '../src/shared/types.ts'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 2, 9)

let t = T0
let store: Store

beforeEach(() => {
  t = T0
  store = new Store(':memory:', { now: () => t })
  store.addComponent({ id: 'api', name: 'API', group: 'Core' })
  for (const id of ['ana', 'tom']) store.addResponder({ id, name: id, email: `${id}@x.test` })
  store.setRotation({
    id: 'r', name: 'Primary', startsAt: T0, shiftHours: 24, memberIds: ['ana', 'tom'],
    escalation: [{ target: { type: 'primary' }, afterMinutes: 0 }],
  })
})

const alert = (extra: Partial<AlertPayload> = {}): AlertPayload => ({
  fingerprint: 'check:api', status: 'failing', title: 'API check failing', source: 'checkly', componentId: 'api', severity: 'sev1', ...extra,
})
const brief = (id: number) => heuristicBrief(store.getIncident(id), store.components(), store.shiftAt(t), t)

describe('situation brief', () => {
  it('a fresh alert: nobody owns it, customers not told, cause unknown', () => {
    const id = store.ingestAlert(alert()).incident!.id
    const b = brief(id)
    expect(b.headline).toMatch(/owner: nobody yet\. Cause unknown/)
    expect(b.known.join(' ')).toMatch(/Customers have not been told/)
    expect(b.doing[0]).toMatch(/Nobody owns it yet/)
    expect(b.suggestions[0]).toMatchObject({ urgent: true, text: expect.stringMatching(/Acknowledge/) })
    expect(b.openQuestions.join(' ')).toMatch(/What changed shortly before 09:00 UTC/)
  })

  it('flags a status page that has gone quiet for too long', () => {
    const id = store.ingestAlert(alert()).incident!.id
    store.acknowledge(id, 'ana')
    store.postUpdate(id, { message: 'Looking into it.', author: 'ana', public: true })
    t += 45 * MIN
    const b = brief(id)
    expect(b.suggestions.find((s) => /haven't heard from us in 45 min/.test(s.text))?.urgent).toBe(true)
    expect(b.suggestions.some((s) => /second responder \(tom/.test(s.text))).toBe(true)
  })

  it('first update overdue only after 15 minutes', () => {
    const id = store.ingestAlert(alert()).incident!.id
    t += 10 * MIN
    expect(brief(id).suggestions.find((s) => /first status page update/.test(s.text))?.urgent).toBe(false)
    t += 10 * MIN
    expect(brief(id).suggestions.find((s) => /nothing on the status page/.test(s.text))?.urgent).toBe(true)
  })

  it('in monitoring: counts down to resolve, then suggests resolving', () => {
    const id = store.ingestAlert(alert()).incident!.id
    store.acknowledge(id, 'ana')
    store.postUpdate(id, { status: 'identified', message: 'Bad deploy. Rolling back.', author: 'ana' })
    t += 5 * MIN
    store.ingestAlert(alert({ status: 'recovered' }))
    t += 10 * MIN
    let b = brief(id)
    expect(b.known.join(' ')).toMatch(/Cause identified: Bad deploy/)
    expect(b.known.join(' ')).toMatch(/check has been passing for 10 min/)
    expect(b.suggestions.some((s) => /20 min to go/.test(s.text))).toBe(true)
    t += 25 * MIN
    b = brief(id)
    expect(b.suggestions.some((s) => /Stable for 35 min.*resolve/.test(s.text))).toBe(true)
  })

  it('shows the latest responder updates, newest first, marking internal ones', () => {
    const id = store.ingestAlert(alert()).incident!.id
    store.acknowledge(id, 'ana')
    store.postUpdate(id, { message: 'Checking the load balancer.', author: 'ana', public: false })
    t += MIN
    store.postUpdate(id, { message: 'Rolling back release 42.', author: 'tom', public: false })
    const b = brief(id)
    expect(b.doing[0]).toMatch(/^ana owns it/)
    expect(b.doing[1]).toMatch(/^tom, 0 min ago \(internal\): Rolling back release 42/)
  })

  it('Claude brief is reused until the timeline changes, and falls back on failure', async () => {
    const id = store.ingestAlert(alert()).incident!.id
    const client = {
      beta: {
        messages: {
          parse: async () => ({
            stop_reason: 'end_turn',
            parsed_output: { headline: 'AI headline', known: ['k'], doing: ['d'], suggestions: [{ text: 's', urgent: false }], openQuestions: [] },
          }),
        },
      },
    } as unknown as ClaudeClient
    const briefer = createBriefer({ engine: 'claude', client })
    const ai = await briefer.refresh(brief(id), 'briefing', t)
    expect(ai).toMatchObject({ engine: 'claude', headline: 'AI headline' })
    expect(briefer.current(store.getIncident(id), brief(id)).headline).toBe('AI headline')

    store.acknowledge(id, 'ana')
    const after = briefer.current(store.getIncident(id), brief(id))
    expect(after).toMatchObject({ engine: 'heuristic', aiOutdated: true })

    const failing = createBriefer({ engine: 'claude', client: { beta: { messages: { parse: async () => { throw new Error('timeout') } } } } as unknown as ClaudeClient })
    const fb = await failing.refresh(brief(id), 'briefing', t)
    expect(fb.engine).toBe('heuristic')
    expect(fb.fallbackReason).toMatch(/timeout/)
  })
})

describe('situation brief, resolved', () => {
  it('describes how long it lasted, not how long ago', () => {
    const id = store.ingestAlert(alert()).incident!.id
    store.acknowledge(id, 'ana')
    t += 4 * MIN
    store.ingestAlert(alert({ status: 'recovered' }))
    t += 30 * MIN
    store.postUpdate(id, { status: 'resolved', message: 'Stable.', author: 'ana', public: false })
    t += 20 * 24 * 60 * MIN
    const b = brief(id)
    expect(b.headline).toBe('Resolved after 34 min.')
    expect(b.known).toContain('Mitigated after 4 min, resolved after 34 min.')
    expect(b.known).toContain('Customers were never told.')
    expect(b.doing[0]).toBe('ana owns it (acknowledged after 0 min).')
    expect(b.known.join(' ')).not.toMatch(/ago|days/)
    expect(b.suggestions).toEqual([{ text: 'Draft the postmortem while the details are fresh.', urgent: false }])
  })
})
