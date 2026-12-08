// Demo data: a small platform with a weekly rotation and a few past incidents, created
// through the same Store methods the API uses (with a rewound clock).
import type { Store } from './store.ts'
import type { AffectedComponent, Severity } from '../shared/types.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN

export function seed(store: Store, setClock: (t: number | null) => void, now = Date.now()) {
  const components = [
    { id: 'api', name: 'Public API', group: 'Core' },
    { id: 'dashboard', name: 'Web dashboard', group: 'Core' },
    { id: 'runners-eu', name: 'Check runners (EU)', group: 'Monitoring' },
    { id: 'runners-us', name: 'Check runners (US)', group: 'Monitoring' },
    { id: 'alerting', name: 'Alert delivery', group: 'Notifications' },
    { id: 'status-pages', name: 'Status pages', group: 'Notifications' },
  ]
  components.forEach((c, i) => store.addComponent({ ...c, position: i }))

  const people = [
    { id: 'ana', name: 'Ana Ruiz', email: 'ana@example.com' },
    { id: 'tomasz', name: 'Tomasz Nowak', email: 'tomasz@example.com' },
    { id: 'lena', name: 'Lena Fischer', email: 'lena@example.com' },
    { id: 'ravi', name: 'Ravi Menon', email: 'ravi@example.com' },
    { id: 'sam', name: 'Sam Okafor (EM)', email: 'sam@example.com' },
  ]
  people.forEach((p) => store.addResponder(p))

  // Weekly shifts handing over Monday 09:00 UTC.
  const d = new Date(now - 8 * DAY)
  const daysSinceMonday = (d.getUTCDay() + 6) % 7
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daysSinceMonday, 9)
  store.setRotation({
    id: 'platform',
    name: 'Platform primary',
    startsAt: monday,
    shiftHours: 168,
    memberIds: ['ana', 'tomasz', 'lena', 'ravi'],
    escalation: [
      { target: { type: 'primary' }, afterMinutes: 0 },
      { target: { type: 'secondary' }, afterMinutes: 5 },
      { target: { type: 'responder', responderId: 'sam' }, afterMinutes: 15 },
    ],
  })

  type Step = { at: number; status?: 'identified' | 'monitoring' | 'resolved'; message: string }
  const past = (input: {
    daysAgo: number
    title: string
    severity: Severity
    affected: AffectedComponent[]
    opened: string
    ackAfter: number
    ackBy: string
    steps: Step[]
  }) => {
    const start = now - input.daysAgo * DAY
    setClock(start)
    const inc = store.createIncident({
      title: input.title,
      severity: input.severity,
      affected: input.affected,
      message: input.opened,
      author: input.ackBy,
    })
    setClock(start + input.ackAfter * MIN)
    store.acknowledge(inc.id, input.ackBy)
    for (const s of input.steps) {
      setClock(start + s.at * MIN)
      store.postUpdate(inc.id, { status: s.status, message: s.message, author: input.ackBy })
    }
  }

  past({
    daysAgo: 62,
    title: 'Elevated API latency in eu-west',
    severity: 'sev3',
    affected: [{ componentId: 'api', impact: 'degraded' }],
    opened: 'Some API requests are slower than usual. We are looking into it.',
    ackAfter: 2,
    ackBy: 'Lena Fischer',
    steps: [
      { at: 14, status: 'identified', message: 'A slow database query after this morning\'s migration. Rolling back.' },
      { at: 40, status: 'monitoring', message: 'Rollback complete; latency is back to normal.' },
      { at: 70, status: 'resolved', message: 'Latency has stayed normal for 30 minutes.' },
    ],
  })
  past({
    daysAgo: 41,
    title: 'Delayed check runs in US regions',
    severity: 'sev2',
    affected: [{ componentId: 'runners-us', impact: 'partial_outage' }],
    opened: 'Some checks in US regions are running late.',
    ackAfter: 4,
    ackBy: 'Tomasz Nowak',
    steps: [
      { at: 12, status: 'identified', message: 'A runner pool stopped scaling up. Adding capacity manually.' },
      { at: 25, status: 'monitoring', message: 'Backlog cleared; checks are on schedule.' },
      { at: 55, status: 'resolved', message: 'Resolved. Autoscaling fix is deployed.' },
    ],
  })
  past({
    daysAgo: 23,
    title: 'Alert emails delayed',
    severity: 'sev2',
    affected: [{ componentId: 'alerting', impact: 'partial_outage' }],
    opened: 'Email alerts are arriving up to 20 minutes late. Slack and webhook alerts are not affected.',
    ackAfter: 3,
    ackBy: 'Ravi Menon',
    steps: [
      { at: 20, status: 'identified', message: 'Our email provider is throttling us. Switching to the backup provider.' },
      { at: 55, status: 'monitoring', message: 'Backup provider is live and the queue is draining.' },
      { at: 90, status: 'resolved', message: 'All queued alerts were delivered.' },
    ],
  })
  past({
    daysAgo: 9,
    title: 'Dashboard unavailable after deploy',
    severity: 'sev1',
    affected: [{ componentId: 'dashboard', impact: 'major_outage' }],
    opened: 'The web dashboard is not loading. Checks and alerts keep running.',
    ackAfter: 1,
    ackBy: 'Ana Ruiz',
    steps: [
      { at: 6, status: 'identified', message: 'A bad frontend deploy. Rolling back.' },
      { at: 18, status: 'monitoring', message: 'Rollback complete. The dashboard is loading again.' },
      { at: 45, status: 'resolved', message: 'Resolved. We are adding a smoke test to the deploy pipeline.' },
    ],
  })

  // An alert-born incident that was handled internally and never published.
  setClock(now - 3 * DAY)
  const { incident } = store.ingestAlert({
    fingerprint: 'check:eu-api-health',
    status: 'failing',
    title: 'EU API health check failing',
    source: 'checkly',
    componentId: 'runners-eu',
    severity: 'sev3',
  })
  setClock(now - 3 * DAY + 3 * MIN)
  store.ingestAlert({ fingerprint: 'check:eu-api-health', status: 'recovered', title: 'EU API health check', source: 'checkly' })
  setClock(now - 3 * DAY + 20 * MIN)
  store.postUpdate(incident!.id, {
    status: 'resolved',
    message: 'Network blip in one runner location. No customer impact.',
    author: 'Ana Ruiz',
    public: false,
  })

  // A noisy check: opens incidents that recover by themselves, and sometimes flaps.
  // It gives the Signals page something to flag.
  const noisy = { fingerprint: 'check:us-dns-latency', title: 'US DNS latency check failing', source: 'checkly', componentId: 'runners-us', severity: 'sev3' as const }
  for (const [daysAgo, flap] of [[27, false], [19, true], [12, false], [6, true], [2, false]] as const) {
    const t0 = now - daysAgo * DAY
    setClock(t0)
    const { incident: n } = store.ingestAlert({ ...noisy, status: 'failing' })
    setClock(t0 + 4 * MIN)
    store.ingestAlert({ ...noisy, status: 'recovered' })
    if (flap) {
      setClock(t0 + 9 * MIN)
      store.ingestAlert({ ...noisy, status: 'failing' })
      setClock(t0 + 12 * MIN)
      store.ingestAlert({ ...noisy, status: 'recovered' })
    }
    setClock(t0 + 40 * MIN)
    store.postUpdate(n!.id, { status: 'resolved', message: 'Recovered on its own. No customer impact.', author: 'Ravi Menon', public: false })
  }

  setClock(null)
}
