// Postmortem drafts and alert-quality reports. Both are computed from the timeline, which
// is the one record of what happened, so they never disagree with it.
import type { Component, IncidentWithTimeline, SignalRow } from '../shared/types.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN

const iso = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
const strip = (m: string) => m.replace(/^\[\w+\] /, '')

export function minutes(ms: number) {
  const m = Math.round(ms / MIN)
  return m < 90 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}

// ------------------------------------------------------------------ postmortem

/**
 * A blameless postmortem draft. It fills in everything the timeline already knows and leaves
 * clearly marked gaps for the parts only people can write (root cause, lessons).
 */
export function postmortemDraft(inc: IncidentWithTimeline, components: Component[]): string {
  const name = (id: string) => components.find((c) => c.id === id)?.name ?? id
  const firstPublic = inc.timeline.find((t) => t.public)
  const pages = inc.timeline.filter((t) => t.kind === 'page')
  const flaps = inc.timeline.filter((t) => t.kind === 'alert' && t.message.includes('flapping')).length
  const identified = inc.timeline.find((t) => t.message.startsWith('[identified]'))
  const resolvedEntry = [...inc.timeline].reverse().find((t) => t.kind === 'resolved')
  const end = inc.resolvedAt ?? Date.now()

  const went: { well: string[]; badly: string[] } = { well: [], badly: [] }
  if (inc.acknowledgedAt) {
    const tta = inc.acknowledgedAt - inc.createdAt
    ;(tta <= 5 * MIN ? went.well : went.badly).push(`Acknowledged in ${minutes(tta)}${tta > 5 * MIN ? ' (target: 5 min)' : ''}.`)
  } else went.badly.push('Never acknowledged.')
  if (pages.length > 1) went.badly.push(`Paging escalated past the primary (${pages.length} pages sent).`)
  if (firstPublic) {
    const lag = firstPublic.at - inc.createdAt
    ;(lag <= 15 * MIN ? went.well : went.badly).push(`First customer update ${minutes(lag)} after the incident opened${lag > 15 * MIN ? ' (target: 15 min)' : ''}.`)
  } else if (inc.severity !== 'sev3') went.badly.push('Customers were never told: no public update was posted.')
  if (flaps) went.badly.push(`The check flapped ${flaps} time${flaps === 1 ? '' : 's'}, which reopened the incident and restarted paging.`)
  if (inc.alertCount > 5) went.badly.push(`${inc.alertCount} alerts for one incident. Consider alerting on the first failure only.`)

  const lines = [
    `# Postmortem: ${inc.title}`,
    '',
    `> Draft generated from incident #${inc.id}. Blameless: describe systems and decisions, not people.`,
    '',
    '## Summary',
    '',
    `| | |`,
    `| --- | --- |`,
    `| Severity | ${inc.severity.toUpperCase()} |`,
    `| Impact | ${inc.affected.length ? inc.affected.map((a) => `${name(a.componentId)} (${a.impact.replace('_', ' ')})`).join(', ') : 'not recorded'} |`,
    `| Started | ${iso(inc.createdAt)} |`,
    `| Time to acknowledge | ${inc.acknowledgedAt ? minutes(inc.acknowledgedAt - inc.createdAt) : 'never'} |`,
    `| Time to mitigate | ${inc.mitigatedAt ? minutes(inc.mitigatedAt - inc.createdAt) : 'not mitigated'} |`,
    `| Time to resolve | ${inc.resolvedAt ? minutes(inc.resolvedAt - inc.createdAt) : 'still open'} |`,
    `| Customer-facing duration | ${minutes((inc.mitigatedAt ?? end) - inc.createdAt)} |`,
    `| Alerts / pages | ${inc.alertCount} / ${pages.length} |`,
    `| Detected by | ${inc.source === 'manual' ? 'a person (manual declaration)' : `${inc.source} alert`} |`,
    '',
    '## What happened',
    '',
    identified ? strip(identified.message) : '_TODO: describe the failure in two or three sentences._',
    '',
    '## How it was fixed',
    '',
    resolvedEntry ? strip(resolvedEntry.message) : '_TODO_',
    '',
    '## Root cause',
    '',
    '_TODO: why did it happen, and why didn\'t anything stop it earlier? Ask "why" until you reach something we can change._',
    '',
    '## What went well',
    '',
    ...(went.well.length ? went.well.map((l) => `- ${l}`) : ['- _TODO_']),
    '',
    '## What could have gone better',
    '',
    ...(went.badly.length ? went.badly.map((l) => `- ${l}`) : ['- _TODO_']),
    '',
    '## Action items',
    '',
    '| Action | Owner | Due |',
    '| --- | --- | --- |',
    '| _TODO_ | | |',
    '',
    '## Timeline (UTC)',
    '',
    ...inc.timeline.map((t) => `- **${iso(t.at).slice(11, 16)}** ${t.kind}${t.public ? ' (public)' : ''}, ${t.author}: ${strip(t.message)}`),
    '',
  ]
  return lines.join('\n')
}

// ------------------------------------------------------------------ alert quality

function median(values: number[]) {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

/**
 * Which checks are worth waking someone up for. A check that keeps opening incidents that
 * recover on their own, without anyone telling customers, is noise: it costs sleep and
 * teaches responders to ignore pages.
 */
export function signalReport(incidents: IncidentWithTimeline[], windowDays: number, now: number): SignalRow[] {
  const byCheck = new Map<string, IncidentWithTimeline[]>()
  for (const i of incidents) {
    if (!i.fingerprint || i.createdAt < now - windowDays * DAY) continue
    byCheck.set(i.fingerprint, [...(byCheck.get(i.fingerprint) ?? []), i])
  }
  const rows: SignalRow[] = [...byCheck].map(([fingerprint, list]) => {
    const flaps = list.reduce((n, i) => n + i.timeline.filter((t) => t.kind === 'alert' && t.message.includes('flapping')).length, 0)
    const selfResolved = list.filter(
      (i) => i.status === 'resolved' && i.timeline.some((t) => t.kind === 'recovered') && !i.timeline.some((t) => t.public),
    ).length
    const mttm = median(list.filter((i) => i.mitigatedAt).map((i) => (i.mitigatedAt! - i.createdAt) / MIN))
    const alerts = list.reduce((n, i) => n + i.alertCount, 0)

    let verdict: SignalRow['verdict'] = 'healthy'
    const allOpen = list.every((i) => i.status !== 'resolved')
    let advice = allOpen
      ? 'Its incident is still open. Judge it once it is resolved.'
      : selfResolved === 0
        ? 'Every incident from this check needed a person. Keep paging for it.'
        : `Not enough history to judge yet (${list.length} incident${list.length === 1 ? '' : 's'}, ${selfResolved} fixed itself).`
    if (flaps >= 2) {
      verdict = 'flapping'
      advice = 'Fails and recovers repeatedly. Require consecutive failures or more than one location before alerting.'
    } else if (list.length >= 3 && selfResolved / list.length >= 0.6) {
      verdict = 'noisy'
      advice = `${selfResolved} of ${list.length} incidents recovered on their own with no customer impact. Lower its severity, add a retry, or stop paging for it.`
    }
    return {
      fingerprint,
      source: list[0]!.source,
      incidents: list.length,
      alerts,
      flaps,
      selfResolved,
      medianMinutesToMitigate: mttm === null ? null : Math.round(mttm),
      verdict,
      advice,
    }
  })
  const rank = { flapping: 0, noisy: 1, healthy: 2 }
  return rows.sort((a, b) => rank[a.verdict] - rank[b.verdict] || b.incidents - a.incidents)
}
