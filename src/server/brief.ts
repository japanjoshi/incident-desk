// The situation brief: a live "where are we" for an incident. It answers the three questions
// everyone joining an incident asks: what do we know, what are we doing, what should happen next.
//
// The triage note is written once, when an incident opens. The brief is rebuilt from the
// timeline every time it is read, so it follows the incident as it changes. Like triage, it only
// suggests: it never acknowledges, changes status or publishes.
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import * as z from 'zod/v4'
import type { Component, IncidentWithTimeline, Shift, SituationBrief, TriageNote } from '../shared/types.ts'
import type { ClaudeClient } from './triage.ts'

const MIN = 60_000
const STATUS_GAP = 30 * MIN // customers should hear from us at least this often
const FIRST_UPDATE = 15 * MIN
const STABLE_BEFORE_RESOLVE = 30 * MIN
const STUCK_INVESTIGATING = 30 * MIN

const strip = (m: string) => m.replace(/^\[\w+\] /, '')
const since = (ms: number) => {
  const m = Math.max(0, Math.round(ms / MIN))
  if (m < 90) return `${m} min`
  if (m < 48 * 60) return `${Math.floor(m / 60)} h ${m % 60} min`
  return `${Math.round(m / 1440)} days`
}
const impactWord = { degraded: 'degraded', partial_outage: 'partial outage', major_outage: 'major outage' } as const

export function heuristicBrief(
  inc: IncidentWithTimeline,
  components: Component[],
  shift: Shift,
  now: number,
  triage: TriageNote | null = null,
): SituationBrief {
  const name = (id: string) => components.find((c) => c.id === id)?.name ?? id
  const tl = inc.timeline
  const open = inc.status !== 'resolved'
  const humanUpdates = tl.filter((t) => t.kind === 'update' || t.kind === 'resolved')
  const publicEntries = tl.filter((t) => t.public)
  const lastPublic = publicEntries.at(-1)
  const identified = [...humanUpdates].reverse().find((t) => t.message.startsWith('[identified]'))
  const recovered = [...tl].reverse().find((t) => t.kind === 'recovered')
  const lastAlert = [...tl].reverse().find((t) => t.kind === 'alert' || t.kind === 'created')
  const flaps = tl.filter((t) => t.kind === 'alert' && t.message.includes('flapping')).length
  const pages = tl.filter((t) => t.kind === 'page')
  const statusSince = [...tl].reverse().find((t) => t.message.startsWith(`[${inc.status}]`))?.at ?? inc.createdAt
  const age = now - inc.createdAt

  // ---------------------------------------------------------------- what we know
  const known: string[] = []
  known.push(
    inc.affected.length
      ? `Impact: ${inc.affected.map((a) => `${name(a.componentId)} (${impactWord[a.impact]})`).join(', ')}.`
      : 'Impact: no components linked yet, so the scope is unknown.',
  )
  known.push(
    `${inc.source === 'manual' ? 'Declared by a person' : `Detected by a ${inc.source} alert`}${open ? ` ${since(age)} ago` : ''}` +
      (inc.alertCount > 1 ? `; the check has fired ${inc.alertCount} times` : '') +
      (flaps ? ` and flapped ${flaps} time${flaps === 1 ? '' : 's'}` : '') +
      '.',
  )
  known.push(identified ? `Cause identified: ${strip(identified.message)}` : open ? 'Cause: not identified yet.' : 'Cause: never recorded.')
  if (inc.mitigatedAt && !open) known.push(`Mitigated after ${since(inc.mitigatedAt - inc.createdAt)}, resolved after ${since((inc.resolvedAt ?? now) - inc.createdAt)}.`)
  else if (inc.mitigatedAt)
    known.push(
      recovered && recovered.at >= (lastAlert?.at ?? 0)
        ? `Mitigated ${since(now - inc.mitigatedAt)} ago; the check has been passing for ${since(now - recovered.at)}.`
        : `Mitigated ${since(now - inc.mitigatedAt)} ago.`,
    )
  if (!open) known.push(publicEntries.length ? `Customers got ${publicEntries.length} public update${publicEntries.length === 1 ? '' : 's'}.` : 'Customers were never told.')
  else known.push(
    lastPublic
      ? `Customers last heard from us ${since(now - lastPublic.at)} ago (${publicEntries.length} public update${publicEntries.length === 1 ? '' : 's'}).`
      : 'Customers have not been told anything yet.',
  )

  // ---------------------------------------------------------------- what we're doing
  const doing: string[] = []
  if (inc.acknowledgedAt) doing.push(`${inc.acknowledgedBy} owns it (acknowledged after ${since(inc.acknowledgedAt - inc.createdAt)}).`)
  else if (!open) doing.push(`Never acknowledged (${pages.length} page${pages.length === 1 ? '' : 's'} sent).`)
  else doing.push(`Nobody owns it yet. Paging is at level ${inc.escalationLevel} (${pages.length} page${pages.length === 1 ? '' : 's'} sent).`)
  for (const u of humanUpdates.slice(-2).reverse())
    doing.push(`${u.author}, ${open ? `${since(now - u.at)} ago` : `at +${since(u.at - inc.createdAt)}`}${u.public ? '' : ' (internal)'}: ${strip(u.message)}`)
  if (open && !humanUpdates.length) doing.push('No updates from responders yet.')

  // ---------------------------------------------------------------- suggestions
  const suggestions: SituationBrief['suggestions'] = []
  const suggest = (text: string, urgent = false) => suggestions.push({ text, urgent })
  if (open) {
    if (!inc.acknowledgedAt) suggest('Acknowledge to take ownership and stop escalation.', true)
    const customerFacing = inc.severity !== 'sev3' || inc.affected.some((a) => a.impact !== 'degraded')
    if (!lastPublic && customerFacing)
      suggest(
        age > FIRST_UPDATE
          ? `Open ${since(age)} with nothing on the status page (target: first update within 15 min). Post one now, even if it only says you're investigating.`
          : 'Post a first status page update within 15 minutes of opening.',
        age > FIRST_UPDATE,
      )
    else if (lastPublic && now - lastPublic.at > STATUS_GAP)
      suggest(`Customers haven't heard from us in ${since(now - lastPublic.at)}. Post an update, even if nothing has changed.`, true)
    if (inc.status === 'investigating' && now - statusSince > STUCK_INVESTIGATING)
      suggest(`Investigating for ${since(now - statusSince)} without a cause. Consider pulling in a second responder (${shift.secondary.name} is secondary on call).`)
    if (inc.status === 'monitoring') {
      const stableFor = now - (recovered?.at ?? inc.mitigatedAt ?? now)
      suggest(
        stableFor >= STABLE_BEFORE_RESOLVE
          ? `Stable for ${since(stableFor)}. If nothing else is wrong, resolve it and tell customers.`
          : `Keep watching: resolve after 30 min stable (${since(STABLE_BEFORE_RESOLVE - stableFor)} to go).`,
      )
    }
    if (flaps) suggest('The check is flapping. Look for something intermittent (one bad host, a network path) before assuming it is fixed.')
    const fix = triage?.similar.find((s) => s.whatFixedIt)
    if (fix && !identified) suggest(`#${fix.id} looked like this. Check whether its fix applies: "${fix.whatFixedIt}"`)
    if (!inc.affected.length) suggest('Link the affected components so the status page shows the right ones.')
  } else if (inc.severity !== 'sev3' || publicEntries.length) {
    suggest('Draft the postmortem while the details are fresh.')
  }

  // ---------------------------------------------------------------- open questions
  const openQuestions: string[] = []
  if (open) {
    if (!identified) openQuestions.push(`What changed shortly before ${new Date(inc.createdAt).toISOString().slice(11, 16)} UTC? (deploys, config, traffic, dependencies)`)
    if (!inc.affected.length) openQuestions.push('Which customers or regions are affected?')
    if (inc.mitigatedAt && !identified) openQuestions.push('It recovered, but do we know why? A fix nobody understands can come back.')
    if (identified && inc.status !== 'monitoring') openQuestions.push('Is the fix in progress a real fix or a workaround that needs a follow-up?')
  }

  const owner = inc.acknowledgedAt ? inc.acknowledgedBy : 'nobody yet'
  const headline = open
    ? `${inc.severity.toUpperCase()}, ${inc.status}, open ${since(age)}, owner: ${owner}. ${identified ? 'Cause known.' : 'Cause unknown.'}`
    : `Resolved after ${since((inc.resolvedAt ?? now) - inc.createdAt)}${identified ? `. Cause: ${strip(identified.message)}` : '.'}`

  return {
    incidentId: inc.id,
    at: now,
    engine: 'heuristic',
    basedOnEvents: tl.length,
    headline,
    known,
    doing,
    suggestions: suggestions.sort((a, b) => Number(b.urgent) - Number(a.urgent)),
    openQuestions,
  }
}

// ------------------------------------------------------------------ Claude engine

const ClaudeBrief = z.object({
  headline: z.string().describe('One sentence: severity, state, who owns it, whether the cause is known.'),
  known: z.array(z.string()).describe('Facts established by the timeline. No guesses.'),
  doing: z.array(z.string()).describe('Who is doing what right now, from the most recent updates.'),
  suggestions: z
    .array(z.object({ text: z.string(), urgent: z.boolean() }))
    .describe('Up to 5 concrete next actions for the responders, most urgent first.'),
  openQuestions: z.array(z.string()).describe('What the team still needs to find out.'),
})

const SYSTEM = `You keep the running "where are we" notes for an incident, for responders who
are joining or coming back to it. You write notes; you never take actions.

Use only facts in the briefing. Keep every line short. "known" is facts only; put hypotheses in
"openQuestions". Suggestions should be concrete and follow common incident practice: someone owns
the incident, customers hear from us at least every 30 minutes for customer-facing incidents, an
incident is resolved only after it has been stable for a while, and a cause that is not understood
is still an open question. Mark a suggestion urgent only if delaying it makes things worse.

A built-in analysis of the same incident is included. Its timings and rules are reliable; improve
its wording and add what it misses.`

export async function claudeBrief(client: ClaudeClient, briefing: string, base: SituationBrief, now: number): Promise<SituationBrief> {
  const response = await client.beta.messages.parse(
    {
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: betaZodOutputFormat(ClaudeBrief) },
      system: SYSTEM,
      messages: [
        {
          role: 'user',
          content: `<incident_briefing>\n${briefing}</incident_briefing>\n\n<builtin_analysis>\n${JSON.stringify(
            { headline: base.headline, known: base.known, doing: base.doing, suggestions: base.suggestions, openQuestions: base.openQuestions },
            null,
            2,
          )}\n</builtin_analysis>`,
        },
      ],
    },
    { timeout: 60_000 },
  )
  if (response.stop_reason === 'refusal') throw new Error('model declined the request')
  const out = response.parsed_output
  if (!out) throw new Error(`no structured output (stop_reason ${response.stop_reason})`)
  return { ...base, ...out, suggestions: out.suggestions.slice(0, 5), engine: 'claude', at: now }
}

/**
 * Keeps one brief per incident. The built-in brief is cheap, so it is rebuilt on every read.
 * A Claude brief is reused until the timeline changes, then the built-in one is shown again
 * (marked as newer) until someone asks Claude to refresh it.
 */
export function createBriefer(opts: { engine: 'heuristic' | 'claude'; client?: ClaudeClient }) {
  const ai = new Map<number, SituationBrief>()

  return {
    current(inc: IncidentWithTimeline, base: SituationBrief): SituationBrief {
      const cached = ai.get(inc.id)
      if (cached && cached.basedOnEvents === inc.timeline.length) return cached
      return cached ? { ...base, aiOutdated: true } : base
    },
    async refresh(base: SituationBrief, briefing: string, now: number): Promise<SituationBrief> {
      if (opts.engine !== 'claude' || !opts.client) return base
      try {
        const b = await claudeBrief(opts.client, briefing, base, now)
        ai.set(b.incidentId, b)
        return b
      } catch (e) {
        return { ...base, fallbackReason: `Claude unavailable (${(e as Error).message}); showing the built-in brief.` }
      }
    },
  }
}
