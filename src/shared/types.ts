// Types shared by the API, the web app and the CLI.

export type Severity = 'sev1' | 'sev2' | 'sev3'

/** Public lifecycle, the one customers see on the status page. */
export type IncidentStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved'

/** How badly an incident hurts a component. Ordered from least to most severe. */
export type Impact = 'operational' | 'degraded' | 'partial_outage' | 'major_outage'

export const IMPACT_ORDER: Impact[] = ['operational', 'degraded', 'partial_outage', 'major_outage']

export type TimelineKind =
  | 'created' // incident opened (by a human or an alert)
  | 'alert' // a repeated alert for the same fingerprint
  | 'recovered' // the source says the check is passing again
  | 'page' // someone was paged
  | 'ack' // a responder took ownership
  | 'update' // a written status update
  | 'resolved'
  | 'triage' // the triage agent's internal note (never public)

export interface Component {
  id: string
  name: string
  group: string
  status: Impact // derived from open incidents
}

export interface Responder {
  id: string
  name: string
  email: string
}

export interface TimelineEntry {
  id: number
  incidentId: number
  at: number
  kind: TimelineKind
  message: string
  author: string
  public: boolean
}

export interface AffectedComponent {
  componentId: string
  impact: Exclude<Impact, 'operational'>
}

export interface Incident {
  id: number
  title: string
  severity: Severity
  status: IncidentStatus
  source: string // "manual", "checkly", "grafana", ...
  fingerprint: string | null // alert dedup key
  alertCount: number
  createdAt: number
  acknowledgedAt: number | null
  acknowledgedBy: string | null
  mitigatedAt: number | null // first moved to monitoring or resolved; ends downtime
  resolvedAt: number | null
  escalationLevel: number // how many escalation levels have been paged
  pagingStartedAt: number // escalation clock; restarts if a mitigated incident fails again
  affected: AffectedComponent[]
}

export interface IncidentWithTimeline extends Incident {
  timeline: TimelineEntry[]
}

export type EscalationTarget =
  | { type: 'primary' }
  | { type: 'secondary' }
  | { type: 'responder'; responderId: string }

export interface EscalationLevel {
  target: EscalationTarget
  afterMinutes: number // minutes after the incident opened, if still unacknowledged
}

export interface Rotation {
  id: string
  name: string
  startsAt: number
  shiftHours: number
  memberIds: string[] // in rotation order
  escalation: EscalationLevel[]
}

export interface Shift {
  start: number
  end: number
  primary: Responder
  secondary: Responder
  /** Set when someone is covering the scheduled primary right now. */
  override?: { id: number; coveringFor: Responder; until: number; reason: string }
}

export interface UptimeDay {
  date: string // YYYY-MM-DD (UTC)
  impact: Impact // worst impact that day
  downtimeMinutes: number // minutes spent in partial or major outage
}

export interface ComponentUptime {
  componentId: string
  days: UptimeDay[]
  uptimePercent: number
}

/** Payload accepted by POST /api/alerts. Deliberately generic so any monitor can send it. */
export interface AlertPayload {
  fingerprint: string
  status: 'failing' | 'degraded' | 'recovered'
  title: string
  source?: string
  severity?: Severity
  componentId?: string
  message?: string
}

export interface ResponseMetrics {
  windowDays: number
  incidents: number
  /** Median minutes from open to acknowledge. */
  mttaMinutes: number | null
  /** Median minutes from open to mitigated (monitoring or resolved). */
  mttmMinutes: number | null
}

/** What the triage agent hands a responder. Always internal; a human decides what to publish. */
export interface TriageNote {
  incidentId: number
  at: number
  engine: 'heuristic' | 'claude'
  summary: string
  likelyCause: string | null
  suggestedSeverity: Severity
  suggestedPublicUpdate: string
  nextSteps: string[]
  similar: { id: number; title: string; daysAgo: number; whatFixedIt: string | null }[]
  /** Set when the Claude engine was requested but the heuristic answer was used instead. */
  fallbackReason?: string
}

export interface Override {
  id: number
  responderId: string
  start: number
  end: number
  reason: string
}

/** Alert-quality report for one check (fingerprint). */
export interface SignalRow {
  fingerprint: string
  source: string
  incidents: number
  alerts: number
  flaps: number
  /** Incidents that recovered on their own and never needed a customer update. */
  selfResolved: number
  medianMinutesToMitigate: number | null
  verdict: 'healthy' | 'noisy' | 'flapping'
  advice: string
}

/**
 * A live "where are we" for one incident: what we know, what we're doing, what to do next.
 * Rebuilt from the timeline, so it is never out of date with what actually happened.
 */
export interface SituationBrief {
  incidentId: number
  at: number
  engine: 'heuristic' | 'claude'
  /** How many timeline entries the brief was written from; lets the UI say it is out of date. */
  basedOnEvents: number
  headline: string
  known: string[]
  doing: string[]
  suggestions: { text: string; urgent: boolean }[]
  openQuestions: string[]
  fallbackReason?: string
  /** A Claude brief exists but the timeline has moved on since; this is the built-in one. */
  aiOutdated?: boolean
}
