// A compact, plain-text briefing on one incident. Written for an agent (or a human
// joining late) that needs the whole picture in one read, without clicking through a UI.
import type { Component, IncidentWithTimeline, Shift } from '../shared/types.ts'

const iso = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z')
const mins = (ms: number) => `${Math.round(ms / 60_000)} min`

export function incidentContext(
  inc: IncidentWithTimeline,
  components: Component[],
  shift: Shift,
  now: number,
): string {
  const name = (id: string) => components.find((c) => c.id === id)?.name ?? id
  const lines = [
    `# Incident #${inc.id}: ${inc.title}`,
    '',
    `- Severity: ${inc.severity.toUpperCase()}`,
    `- Status: ${inc.status}`,
    `- Source: ${inc.source}${inc.fingerprint ? ` (fingerprint ${inc.fingerprint}, ${inc.alertCount} alert(s))` : ''}`,
    `- Opened: ${iso(inc.createdAt)} (${mins(now - inc.createdAt)} ago)`,
    `- Acknowledged: ${inc.acknowledgedAt ? `${iso(inc.acknowledgedAt)} by ${inc.acknowledgedBy}` : 'NO, still paging'}`,
    inc.mitigatedAt ? `- Mitigated: ${iso(inc.mitigatedAt)} (time to mitigate ${mins(inc.mitigatedAt - inc.createdAt)})` : '- Mitigated: not yet',
    `- On call now: ${shift.primary.name} (primary), ${shift.secondary.name} (secondary)`,
    '',
    '## Affected components',
    ...(inc.affected.length
      ? inc.affected.map((a) => `- ${name(a.componentId)}: ${a.impact.replace('_', ' ')}`)
      : ['- none recorded yet']),
    '',
    '## Timeline (oldest first; [public] entries are on the status page)',
    ...inc.timeline.map(
      (t) => `- ${iso(t.at)} ${t.kind.toUpperCase()}${t.public ? ' [public]' : ''} (${t.author}): ${t.message}`,
    ),
    '',
    ...(inc.status === 'resolved'
      ? ['## Resolved', 'No further actions. For a new occurrence, a new incident is opened.']
      : [
          '## Next actions available',
          ...(inc.acknowledgedAt ? [] : [`- Acknowledge: ir ack ${inc.id} --as "<name>"`]),
          `- Post update: ir update ${inc.id} --status identified --message "<what we know>" [--internal]`,
          `- Resolve: ir resolve ${inc.id} --message "<what fixed it>"`,
        ]),
  ]
  return lines.join('\n') + '\n'
}
