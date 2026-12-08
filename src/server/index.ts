import Anthropic from '@anthropic-ai/sdk'
import { createBriefer } from './brief.ts'
import { createTriageRunner } from './agent.ts'
import { createApp } from './app.ts'
import { seed } from './seed.ts'
import { Store, type Page } from './store.ts'
import type { Incident } from '../shared/types.ts'

const PORT = Number(process.env.PORT ?? 4400)
const DB_PATH = process.env.DB_PATH ?? 'incident-desk.db'
const TICK_MS = Number(process.env.ESCALATION_TICK_MS ?? 15_000)
const NOTIFY_WEBHOOK_URL = process.env.NOTIFY_WEBHOOK_URL
const TRIAGE_ENGINE = process.env.TRIAGE_ENGINE === 'claude' ? 'claude' : 'heuristic'

let clock: number | null = null
const now = () => clock ?? Date.now()
let seeding = false

async function notify(page: Page, incident: Incident) {
  if (seeding) return
  console.log(`[page] #${incident.id} ${incident.severity} "${incident.title}" -> ${page.responder.name} (level ${page.level + 1})`)
  if (!NOTIFY_WEBHOOK_URL) return
  try {
    await fetch(NOTIFY_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'page', page, incident }),
      signal: AbortSignal.timeout(5_000),
    })
  } catch (e) {
    // A failed notification must never break incident handling. Log it and carry on.
    console.error(`[page] webhook delivery failed for incident #${incident.id}:`, (e as Error).message)
  }
}

let runTriage: ((id: number) => Promise<unknown>) | undefined
const store = new Store(DB_PATH, {
  now,
  onPage: (p, i) => void notify(p, i),
  // Triage runs after paging, never before it, and its failures are logged, not thrown.
  onOpened: (id) => {
    if (seeding || !runTriage) return
    runTriage(id).catch((e) => console.error(`[triage] #${id} failed:`, (e as Error).message))
  },
})
// Credentials come from ANTHROPIC_API_KEY or an `ant auth login` profile.
const client = TRIAGE_ENGINE === 'claude' ? new Anthropic() : undefined
const triageRunner = createTriageRunner(store, { engine: TRIAGE_ENGINE, client, now })
const briefer = createBriefer({ engine: TRIAGE_ENGINE, client })
runTriage = triageRunner

if (store.isEmpty()) {
  seeding = true
  seed(store, (t) => (clock = t))
  seeding = false
  console.log(`Seeded demo data into ${DB_PATH}`)
}

setInterval(() => {
  try {
    store.runEscalations()
  } catch (e) {
    console.error('[escalation] tick failed:', e)
  }
}, TICK_MS).unref()

createApp(store, { now, alertToken: process.env.ALERT_TOKEN, runTriage: triageRunner, briefer }).listen(PORT, () => {
  console.log(`Incident Desk on http://localhost:${PORT}  (status page: /status, triage engine: ${TRIAGE_ENGINE})`)
})
