// Pure decision logic. No I/O here, so every rule that matters at 3am is unit tested.
import {
  IMPACT_ORDER,
  type AffectedComponent,
  type AlertPayload,
  type ComponentUptime,
  type EscalationTarget,
  type Impact,
  type Incident,
  type Override,
  type ResponseMetrics,
  type Responder,
  type Rotation,
  type Severity,
  type Shift,
  type UptimeDay,
} from '../shared/types.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

// ---------------------------------------------------------------- impact

export function worstImpact(impacts: Impact[]): Impact {
  return impacts.reduce<Impact>(
    (worst, i) => (IMPACT_ORDER.indexOf(i) > IMPACT_ORDER.indexOf(worst) ? i : worst),
    'operational',
  )
}

/**
 * Current status of a component. Incidents in "monitoring" are mitigated (the check
 * recovered or a fix is out), so they no longer mark the component as down.
 */
export function componentStatus(componentId: string, incidents: Incident[]): Impact {
  return worstImpact(
    incidents
      .filter((i) => i.status !== 'resolved' && i.status !== 'monitoring')
      .flatMap((i) => i.affected)
      .filter((a) => a.componentId === componentId)
      .map((a) => a.impact),
  )
}

// ---------------------------------------------------------------- alerts

export type AlertDecision =
  | { action: 'open'; severity: Severity; affected: AffectedComponent[] }
  | { action: 'append' } // same problem still firing: dedupe into the open incident
  | { action: 'reopen' } // was mitigated, now failing again: flapping
  | { action: 'recover' } // source says it's healthy: move to monitoring, a human resolves
  | { action: 'ignore'; reason: string }

export function severityForAlert(alert: AlertPayload): Severity {
  return alert.severity ?? (alert.status === 'degraded' ? 'sev3' : 'sev2')
}

export function impactForAlert(alert: AlertPayload, severity: Severity): Exclude<Impact, 'operational'> {
  if (alert.status === 'degraded') return 'degraded'
  return severity === 'sev1' ? 'major_outage' : severity === 'sev2' ? 'partial_outage' : 'degraded'
}

/**
 * What to do with an incoming alert, given the unresolved incident (if any) that already
 * owns its fingerprint. One fingerprint never has more than one open incident.
 */
export function decideAlert(open: Incident | null, alert: AlertPayload): AlertDecision {
  if (alert.status === 'recovered') {
    if (!open) return { action: 'ignore', reason: 'recovery for a fingerprint with no open incident' }
    if (open.status === 'monitoring') return { action: 'ignore', reason: 'already monitoring' }
    return { action: 'recover' }
  }
  if (!open) {
    const severity = severityForAlert(alert)
    const affected = alert.componentId
      ? [{ componentId: alert.componentId, impact: impactForAlert(alert, severity) }]
      : []
    return { action: 'open', severity, affected }
  }
  return open.status === 'monitoring' ? { action: 'reopen' } : { action: 'append' }
}

// ---------------------------------------------------------------- on-call

function mod(n: number, m: number) {
  return ((n % m) + m) % m
}

export function shiftAt(rotation: Rotation, responders: Map<string, Responder>, at: number): Shift {
  const n = rotation.memberIds.length
  if (n === 0) throw new Error(`rotation ${rotation.id} has no members`)
  const shiftMs = rotation.shiftHours * 60 * MINUTE
  const index = Math.floor((at - rotation.startsAt) / shiftMs)
  const start = rotation.startsAt + index * shiftMs
  const get = (i: number) => {
    const r = responders.get(rotation.memberIds[mod(i, n)]!)
    if (!r) throw new Error('rotation member is not a responder')
    return r
  }
  return { start, end: start + shiftMs, primary: get(index), secondary: get(index + (n > 1 ? 1 : 0)) }
}

/**
 * Apply schedule overrides ("I'll cover Tuesday night"). The most recently created override
 * covering `at` wins. If the person covering was the secondary, the scheduled primary becomes
 * secondary, so the same person is never paged twice.
 */
export function applyOverrides(shift: Shift, overrides: Override[], responders: Map<string, Responder>, at: number): Shift {
  const active = overrides.filter((o) => o.start <= at && at < o.end).sort((a, b) => b.id - a.id)[0]
  const cover = active && responders.get(active.responderId)
  if (!active || !cover || cover.id === shift.primary.id) return shift
  return {
    ...shift,
    primary: cover,
    secondary: cover.id === shift.secondary.id ? shift.primary : shift.secondary,
    override: { id: active.id, coveringFor: shift.primary, until: active.end, reason: active.reason },
  }
}

export function upcomingShifts(
  rotation: Rotation,
  responders: Map<string, Responder>,
  from: number,
  count: number,
): Shift[] {
  const shifts: Shift[] = []
  let at = from
  for (let i = 0; i < count; i++) {
    const s = shiftAt(rotation, responders, at)
    shifts.push(s)
    at = s.end
  }
  return shifts
}

export function resolveTarget(
  target: EscalationTarget,
  shift: Shift,
  responders: Map<string, Responder>,
): Responder | undefined {
  if (target.type === 'primary') return shift.primary
  if (target.type === 'secondary') return shift.secondary
  return responders.get(target.responderId)
}

/**
 * Escalation levels that are due and not yet paged. Paging stops the moment someone
 * acknowledges. Measured from pagingStartedAt. If the ticker was down, every overdue level fires at once rather than
 * one per tick, so a late page never gets later.
 */
export function dueEscalations(incident: Incident, rotation: Rotation, now: number): number[] {
  if (incident.acknowledgedAt || incident.status === 'resolved') return []
  const elapsed = (now - incident.pagingStartedAt) / MINUTE
  const due: number[] = []
  rotation.escalation.forEach((level, index) => {
    if (index >= incident.escalationLevel && level.afterMinutes <= elapsed) due.push(index)
  })
  return due
}

// ---------------------------------------------------------------- uptime

/** Partial outages count as 30% downtime, a common convention for public status pages. */
const PARTIAL_WEIGHT = 0.3

export function dayKey(t: number) {
  return new Date(t).toISOString().slice(0, 10)
}

export function uptimeFor(componentId: string, incidents: Incident[], days: number, now: number): ComponentUptime {
  const todayStart = Math.floor(now / DAY) * DAY
  const firstDay = todayStart - (days - 1) * DAY
  const relevant = incidents.flatMap((i) =>
    i.affected
      .filter((a) => a.componentId === componentId)
      .map((a) => ({ impact: a.impact, from: i.createdAt, to: i.mitigatedAt ?? now })),
  )

  let weightedDowntime = 0
  const out: UptimeDay[] = []
  for (let d = 0; d < days; d++) {
    const start = firstDay + d * DAY
    const end = Math.min(start + DAY, now)
    let impact: Impact = 'operational'
    let downtime = 0
    for (const r of relevant) {
      const overlap = Math.min(end, r.to) - Math.max(start, r.from)
      if (overlap <= 0) continue
      impact = worstImpact([impact, r.impact])
      const minutes = overlap / MINUTE
      if (r.impact === 'major_outage') {
        downtime += minutes
        weightedDowntime += minutes
      } else if (r.impact === 'partial_outage') {
        downtime += minutes
        weightedDowntime += minutes * PARTIAL_WEIGHT
      }
    }
    out.push({ date: dayKey(start), impact, downtimeMinutes: Math.round(downtime) })
  }
  const totalMinutes = (now - firstDay) / MINUTE
  const uptimePercent = Math.max(0, 100 * (1 - weightedDowntime / totalMinutes))
  return { componentId, days: out, uptimePercent: Math.floor(uptimePercent * 100) / 100 }
}

// ---------------------------------------------------------------- metrics

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

export function responseMetrics(incidents: Incident[], windowDays: number, now: number): ResponseMetrics {
  const recent = incidents.filter((i) => i.createdAt >= now - windowDays * DAY)
  const round = (v: number | null) => (v === null ? null : Math.round(v))
  return {
    windowDays,
    incidents: recent.length,
    mttaMinutes: round(
      median(recent.filter((i) => i.acknowledgedAt).map((i) => (i.acknowledgedAt! - i.createdAt) / MINUTE)),
    ),
    mttmMinutes: round(
      median(recent.filter((i) => i.mitigatedAt).map((i) => (i.mitigatedAt! - i.createdAt) / MINUTE)),
    ),
  }
}
