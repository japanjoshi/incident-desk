// Runs the triage agent for an incident, off the paging path, and stores its note.
import { incidentContext } from './context.ts'
import type { Store } from './store.ts'
import { triage, type ClaudeClient } from './triage.ts'
import type { TriageNote } from '../shared/types.ts'

export interface TriageRunnerOptions {
  engine: 'heuristic' | 'claude'
  client?: ClaudeClient
  now?: () => number
}

export function createTriageRunner(store: Store, opts: TriageRunnerOptions) {
  const now = opts.now ?? Date.now
  const running = new Map<number, Promise<TriageNote>>()

  async function run(incidentId: number): Promise<TriageNote> {
    const inc = store.getIncident(incidentId)
    const components = store.components()
    const briefing = incidentContext(inc, components, store.shiftAt(now()), now())
    const history = store.allWithTimelines().filter((h) => h.status === 'resolved')
    const note = await triage(opts, inc, history, components, briefing, now())
    store.addTriage(note)
    return note
  }

  /** One triage at a time per incident; a second request while one runs gets the same result. */
  return function runTriage(incidentId: number): Promise<TriageNote> {
    const existing = running.get(incidentId)
    if (existing) return existing
    const p = run(incidentId).finally(() => running.delete(incidentId))
    running.set(incidentId, p)
    return p
  }
}
