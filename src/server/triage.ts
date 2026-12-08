// The triage agent. When an incident opens it reads what we know, looks for similar past
// incidents, and leaves an internal note for whoever got paged: a summary, a likely cause,
// next steps and a draft customer update.
//
// It never acknowledges, never changes status, never publishes. Humans keep those decisions.
//
// Two engines: a deterministic one that always works (no network, no keys), and an optional
// Claude one (TRIAGE_ENGINE=claude). If Claude fails, refuses or times out, the deterministic
// note is used and the reason is recorded, so paging is never held up by the agent.
import type Anthropic from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import * as z from 'zod/v4'
import type { Component, Impact, IncidentWithTimeline, Severity, TriageNote } from '../shared/types.ts'
import { worstImpact } from './domain.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN

const stripStatus = (m: string) => m.replace(/^\[\w+\] /, '')

/** The update that best explains what fixed a past incident. */
function whatFixedIt(inc: IncidentWithTimeline): string | null {
  const updates = inc.timeline.filter((t) => t.kind === 'update' || t.kind === 'resolved')
  const identified = updates.find((t) => t.message.startsWith('[identified]'))
  const resolved = updates.find((t) => t.kind === 'resolved')
  const pick = identified ?? resolved
  return pick ? stripStatus(pick.message) : null
}

export function findSimilar(inc: IncidentWithTimeline, history: IncidentWithTimeline[], now: number) {
  const mine = new Set(inc.affected.map((a) => a.componentId))
  return history
    .filter((h) => h.id !== inc.id && h.status === 'resolved')
    .map((h) => {
      const sameCheck = !!inc.fingerprint && h.fingerprint === inc.fingerprint
      const sharedComponent = h.affected.some((a) => mine.has(a.componentId))
      return { h, sameCheck, score: (sameCheck ? 2 : 0) + (sharedComponent ? 1 : 0) }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.h.createdAt - a.h.createdAt)
    .slice(0, 3)
    .map(({ h, sameCheck }) => ({
      id: h.id,
      sameCheck,
      title: h.title,
      daysAgo: Math.max(0, Math.round((now - h.createdAt) / DAY)),
      whatFixedIt: whatFixedIt(h),
    }))
}

const impactPhrase: Record<Exclude<Impact, 'operational'>, string> = {
  degraded: 'slower than usual performance',
  partial_outage: 'errors for some requests',
  major_outage: 'an outage',
}

function list(names: string[]) {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

export function heuristicTriage(
  inc: IncidentWithTimeline,
  history: IncidentWithTimeline[],
  components: Component[],
  now: number,
): TriageNote {
  const name = (id: string) => components.find((c) => c.id === id)?.name ?? id
  const names = inc.affected.map((a) => name(a.componentId))
  const impact = worstImpact(inc.affected.map((a) => a.impact))
  const similar = findSimilar(inc, history, now)
  const flapping = inc.timeline.some((t) => t.kind === 'alert' && t.message.includes('flapping'))
  const hasPublic = inc.timeline.some((t) => t.public)
  const openFor = Math.round((now - inc.createdAt) / MIN)

  const sameCheck = similar.find((s) => s.sameCheck)
  let likelyCause: string | null = null
  if (flapping) likelyCause = 'The check is flapping (passing, then failing again). That usually points to something intermittent, such as one bad host, a network path or a noisy check, rather than a hard outage.'
  else if (sameCheck?.whatFixedIt) likelyCause = `The same check failed ${sameCheck.daysAgo} days ago (#${sameCheck.id}). Then: "${sameCheck.whatFixedIt}"`
  else if (similar[0]?.whatFixedIt) likelyCause = `A similar incident on the same component (#${similar[0].id}, ${similar[0].daysAgo} days ago) was caused by: "${similar[0].whatFixedIt}"`

  const derived: Severity = impact === 'major_outage' ? 'sev1' : impact === 'partial_outage' ? 'sev2' : 'sev3'
  const suggestedSeverity: Severity = derived < inc.severity ? derived : inc.severity // 'sev1' < 'sev2'

  const suggestedPublicUpdate =
    impact === 'operational' || names.length === 0
      ? "We're investigating reports of a problem and will post an update within 30 minutes."
      : `We're investigating ${impactPhrase[impact]} affecting ${list(names)}. We'll post another update within 30 minutes.`

  const nextSteps: string[] = []
  if (!inc.acknowledgedAt) nextSteps.push('Acknowledge to stop paging the next escalation level.')
  if (sameCheck?.whatFixedIt || similar[0]?.whatFixedIt)
    nextSteps.push(`Check whether the fix from #${(sameCheck ?? similar[0])!.id} applies here.`)
  if (names.length) nextSteps.push(`Check recent deploys and config changes to ${list(names)}.`)
  if (inc.alertCount >= 3) nextSteps.push(`The check has fired ${inc.alertCount} times. Confirm the failure from more than one location before widening the response.`)
  if (!hasPublic && (inc.severity === 'sev1' || inc.severity === 'sev2'))
    nextSteps.push('Customers are probably affected and nothing is public yet. Post a status page update.')
  if (suggestedSeverity !== inc.severity) nextSteps.push(`Consider raising severity to ${suggestedSeverity.toUpperCase()} to match the impact.`)

  const summary = [
    `${inc.severity.toUpperCase()} "${inc.title}"`,
    names.length ? `affecting ${list(names)}` : 'with no component linked yet',
    `open ${openFor} min`,
    `${inc.alertCount} alert${inc.alertCount === 1 ? '' : 's'}`,
    inc.acknowledgedAt ? `owned by ${inc.acknowledgedBy}` : 'not acknowledged',
    similar.length ? `${similar.length} similar past incident${similar.length === 1 ? '' : 's'}` : 'no similar past incidents',
  ].join(', ') + '.'

  return {
    incidentId: inc.id,
    at: now,
    engine: 'heuristic',
    summary,
    likelyCause,
    suggestedSeverity,
    suggestedPublicUpdate,
    nextSteps,
    similar: similar.map(({ sameCheck: _, ...s }) => s),
  }
}

// ------------------------------------------------------------------ Claude engine

const ClaudeTriage = z.object({
  summary: z.string().describe('Two sentences at most: what is broken, for whom, since when.'),
  likelyCause: z.string().nullable().describe('Best-supported hypothesis from the evidence, or null if there is not enough evidence.'),
  suggestedSeverity: z.enum(['sev1', 'sev2', 'sev3']),
  suggestedPublicUpdate: z.string().describe('Customer-facing status page text. Plain language, no internal names, no guesses about cause.'),
  nextSteps: z.array(z.string()).describe('Up to 5 concrete actions for the responder, most useful first.'),
})

const SYSTEM = `You are the triage assistant for an on-call engineer who was just paged.
You write one internal note. You do not take actions.

Use only facts in the incident briefing and the past incidents you are given. If something is
unknown, say so instead of guessing. Severity guide: sev1 = major customer-facing outage, sev2 =
partial impact, sev3 = degraded or minor. The suggested public update is a draft for a human to
edit and publish: write it for customers, keep it short, and do not speculate about the cause.`

export type ClaudeClient = Pick<Anthropic, 'beta'>

export async function claudeTriage(
  client: ClaudeClient,
  briefing: string,
  base: TriageNote,
  now: number,
): Promise<TriageNote> {
  const past = base.similar.length
    ? base.similar.map((s) => `- #${s.id} "${s.title}", ${s.daysAgo} days ago. What fixed it: ${s.whatFixedIt ?? 'not recorded'}`).join('\n')
    : '- none found'

  const response = await client.beta.messages.parse(
    {
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: betaZodOutputFormat(ClaudeTriage) },
      system: SYSTEM,
      messages: [
        {
          role: 'user',
          content: `<incident_briefing>\n${briefing}</incident_briefing>\n\n<similar_past_incidents>\n${past}\n</similar_past_incidents>`,
        },
      ],
    },
    { timeout: 60_000 },
  )

  if (response.stop_reason === 'refusal') throw new Error('model declined the request')
  const out = response.parsed_output
  if (!out) throw new Error(`no structured output (stop_reason ${response.stop_reason})`)
  return { ...base, ...out, nextSteps: out.nextSteps.slice(0, 5), engine: 'claude', at: now }
}

/** Run the configured engine; any failure of the Claude engine degrades to the heuristic note. */
export async function triage(
  opts: { engine: 'heuristic' | 'claude'; client?: ClaudeClient },
  inc: IncidentWithTimeline,
  history: IncidentWithTimeline[],
  components: Component[],
  briefing: string,
  now: number,
): Promise<TriageNote> {
  const base = heuristicTriage(inc, history, components, now)
  if (opts.engine !== 'claude' || !opts.client) return base
  try {
    return await claudeTriage(opts.client, briefing, base, now)
  } catch (e) {
    return { ...base, fallbackReason: `Claude triage unavailable (${(e as Error).message}); showing the built-in analysis.` }
  }
}
