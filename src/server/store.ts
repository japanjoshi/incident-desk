// Persistence and the operations that change incidents. Decisions live in domain.ts;
// this file applies them inside transactions.
import { DatabaseSync } from 'node:sqlite'
import {
  applyOverrides,
  componentStatus,
  decideAlert,
  dueEscalations,
  resolveTarget,
  responseMetrics,
  shiftAt,
  upcomingShifts,
  uptimeFor,
  type AlertDecision,
} from './domain.ts'
import type {
  AffectedComponent,
  AlertPayload,
  Component,
  Incident,
  IncidentStatus,
  Override,
  IncidentWithTimeline,
  Responder,
  Rotation,
  Severity,
  Shift,
  TimelineEntry,
  TimelineKind,
  TriageNote,
} from '../shared/types.ts'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS components (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, grp TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS responders (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rotations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, starts_at INTEGER NOT NULL, shift_hours INTEGER NOT NULL,
  member_ids TEXT NOT NULL, escalation TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('sev1','sev2','sev3')),
  status TEXT NOT NULL CHECK (status IN ('investigating','identified','monitoring','resolved')),
  source TEXT NOT NULL,
  fingerprint TEXT,
  alert_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  acknowledged_at INTEGER, acknowledged_by TEXT,
  mitigated_at INTEGER, resolved_at INTEGER,
  escalation_level INTEGER NOT NULL DEFAULT 0,
  paging_started_at INTEGER NOT NULL
);
-- The dedup invariant, enforced by the database: one unresolved incident per fingerprint.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_incident_per_fingerprint
  ON incidents(fingerprint) WHERE resolved_at IS NULL AND fingerprint IS NOT NULL;
CREATE TABLE IF NOT EXISTS incident_components (
  incident_id INTEGER NOT NULL REFERENCES incidents(id),
  component_id TEXT NOT NULL REFERENCES components(id),
  impact TEXT NOT NULL CHECK (impact IN ('degraded','partial_outage','major_outage')),
  PRIMARY KEY (incident_id, component_id)
);
CREATE TABLE IF NOT EXISTS timeline (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL REFERENCES incidents(id),
  at INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, author TEXT NOT NULL,
  public INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS timeline_by_incident ON timeline(incident_id, at);
CREATE TABLE IF NOT EXISTS triage_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL REFERENCES incidents(id),
  at INTEGER NOT NULL, note TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  responder_id TEXT NOT NULL REFERENCES responders(id),
  start_at INTEGER NOT NULL, end_at INTEGER NOT NULL CHECK (end_at > start_at),
  reason TEXT NOT NULL DEFAULT ''
);
`

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

export interface Page {
  incidentId: number
  level: number
  responder: Responder
}

export interface StoreOptions {
  now?: () => number
  onPage?: (page: Page, incident: Incident) => void
  /** Called after an incident opens or reopens (used to start the triage agent). */
  onOpened?: (incidentId: number) => void
}

type Row = Record<string, unknown>

export class Store {
  readonly db: DatabaseSync
  private now: () => number
  private onPage: (page: Page, incident: Incident) => void
  private onOpened: (incidentId: number) => void

  constructor(path = ':memory:', opts: StoreOptions = {}) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;')
    this.db.exec(SCHEMA)
    this.now = opts.now ?? Date.now
    this.onPage = opts.onPage ?? (() => {})
    this.onOpened = opts.onOpened ?? (() => {})
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  // ------------------------------------------------------------ setup

  addComponent(c: { id: string; name: string; group: string; position?: number }) {
    this.db
      .prepare('INSERT INTO components (id, name, grp, position) VALUES (?, ?, ?, ?)')
      .run(c.id, c.name, c.group, c.position ?? 0)
  }

  addResponder(r: Responder) {
    this.db.prepare('INSERT INTO responders (id, name, email) VALUES (?, ?, ?)').run(r.id, r.name, r.email)
  }

  setRotation(r: Rotation) {
    this.db
      .prepare(
        `INSERT INTO rotations (id, name, starts_at, shift_hours, member_ids, escalation) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, starts_at=excluded.starts_at,
           shift_hours=excluded.shift_hours, member_ids=excluded.member_ids, escalation=excluded.escalation`,
      )
      .run(r.id, r.name, r.startsAt, r.shiftHours, JSON.stringify(r.memberIds), JSON.stringify(r.escalation))
  }

  isEmpty() {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM components').get() as { n: number }).n === 0
  }

  // ------------------------------------------------------------ reads

  responders(): Map<string, Responder> {
    const rows = this.db.prepare('SELECT id, name, email FROM responders ORDER BY name').all() as unknown as Responder[]
    return new Map(rows.map((r) => [r.id, { ...r }]))
  }

  rotation(): Rotation {
    const row = this.db.prepare('SELECT * FROM rotations LIMIT 1').get() as Row | undefined
    if (!row) throw new HttpError(500, 'no on-call rotation configured')
    return {
      id: String(row.id),
      name: String(row.name),
      startsAt: Number(row.starts_at),
      shiftHours: Number(row.shift_hours),
      memberIds: JSON.parse(String(row.member_ids)),
      escalation: JSON.parse(String(row.escalation)),
    }
  }

  private toIncident(row: Row): Incident {
    const affected = this.db
      .prepare('SELECT component_id, impact FROM incident_components WHERE incident_id = ? ORDER BY component_id')
      .all(Number(row.id)) as Row[]
    return {
      id: Number(row.id),
      title: String(row.title),
      severity: row.severity as Severity,
      status: row.status as IncidentStatus,
      source: String(row.source),
      fingerprint: (row.fingerprint as string | null) ?? null,
      alertCount: Number(row.alert_count),
      createdAt: Number(row.created_at),
      acknowledgedAt: (row.acknowledged_at as number | null) ?? null,
      acknowledgedBy: (row.acknowledged_by as string | null) ?? null,
      mitigatedAt: (row.mitigated_at as number | null) ?? null,
      resolvedAt: (row.resolved_at as number | null) ?? null,
      escalationLevel: Number(row.escalation_level),
      pagingStartedAt: Number(row.paging_started_at),
      affected: affected.map((a) => ({
        componentId: String(a.component_id),
        impact: a.impact as AffectedComponent['impact'],
      })),
    }
  }

  listIncidents(filter: { open?: boolean; limit?: number } = {}): Incident[] {
    const where = filter.open === true ? 'WHERE resolved_at IS NULL' : filter.open === false ? 'WHERE resolved_at IS NOT NULL' : ''
    const rows = this.db
      .prepare(`SELECT * FROM incidents ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(filter.limit ?? 500) as Row[]
    return rows.map((r) => this.toIncident(r))
  }

  getIncident(id: number): IncidentWithTimeline {
    const row = this.db.prepare('SELECT * FROM incidents WHERE id = ?').get(id) as Row | undefined
    if (!row) throw new HttpError(404, `incident ${id} not found`)
    const timeline = (this.db.prepare('SELECT * FROM timeline WHERE incident_id = ? ORDER BY at, id').all(id) as Row[]).map(
      (t): TimelineEntry => ({
        id: Number(t.id),
        incidentId: Number(t.incident_id),
        at: Number(t.at),
        kind: t.kind as TimelineKind,
        message: String(t.message),
        author: String(t.author),
        public: Boolean(t.public),
      }),
    )
    return { ...this.toIncident(row), timeline }
  }

  components(): Component[] {
    const open = this.listIncidents({ open: true })
    const rows = this.db.prepare('SELECT id, name, grp FROM components ORDER BY position, name').all() as Row[]
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      group: String(r.grp),
      status: componentStatus(String(r.id), open),
    }))
  }

  /** Who is on call at `at`, after overrides. Escalation and the UI both use this. */
  shiftAt(at = this.now()): Shift {
    const responders = this.responders()
    return applyOverrides(shiftAt(this.rotation(), responders, at), this.overrides(at - 1), responders, at)
  }

  onCall(days = 14) {
    const rotation = this.rotation()
    const responders = this.responders()
    const now = this.now()
    const shifts = upcomingShifts(rotation, responders, now, Math.ceil((days * 24) / rotation.shiftHours))
    return { rotation, responders: [...responders.values()], current: this.shiftAt(now), shifts, overrides: this.overrides(now) }
  }

  /** Overrides that end after `from`, soonest first. */
  overrides(from = this.now()): Override[] {
    return (this.db.prepare('SELECT * FROM overrides WHERE end_at > ? ORDER BY start_at, id').all(from) as Row[]).map((r) => ({
      id: Number(r.id),
      responderId: String(r.responder_id),
      start: Number(r.start_at),
      end: Number(r.end_at),
      reason: String(r.reason),
    }))
  }

  addOverride(input: { responderId: string; start: number; end: number; reason?: string }): Override {
    if (!this.responders().has(input.responderId)) throw new HttpError(400, `unknown responder "${input.responderId}"`)
    if (input.end <= input.start) throw new HttpError(400, 'override must end after it starts')
    if (input.end <= this.now()) throw new HttpError(400, 'override is entirely in the past')
    if (input.end - input.start > 14 * 86_400_000) throw new HttpError(400, 'overrides are limited to 14 days; change the rotation instead')
    const r = this.db
      .prepare('INSERT INTO overrides (responder_id, start_at, end_at, reason) VALUES (?, ?, ?, ?)')
      .run(input.responderId, input.start, input.end, input.reason ?? '')
    return this.overrides(0).find((o) => o.id === Number(r.lastInsertRowid))!
  }

  removeOverride(id: number) {
    const r = this.db.prepare('DELETE FROM overrides WHERE id = ?').run(id)
    if (r.changes === 0) throw new HttpError(404, `override ${id} not found`)
  }

  /** Every incident with its timeline. Fine at demo scale; a real deployment would page. */
  allWithTimelines(limit = 2_000): IncidentWithTimeline[] {
    return this.listIncidents({ limit }).map((i) => this.getIncident(i.id))
  }

  addTriage(note: TriageNote) {
    this.tx(() => {
      this.db.prepare('INSERT INTO triage_notes (incident_id, at, note) VALUES (?, ?, ?)').run(note.incidentId, note.at, JSON.stringify(note))
      const engine = note.engine === 'claude' ? 'Claude' : 'built-in analysis'
      this.addTimeline(note.incidentId, 'triage', `Triage note ready (${engine}): ${note.likelyCause ?? note.summary}`, 'triage-agent')
    })
  }

  latestTriage(incidentId: number): TriageNote | null {
    const row = this.db.prepare('SELECT note FROM triage_notes WHERE incident_id = ? ORDER BY id DESC LIMIT 1').get(incidentId) as Row | undefined
    return row ? (JSON.parse(String(row.note)) as TriageNote) : null
  }

  uptime(days = 90) {
    const incidents = this.listIncidents({ limit: 10_000 })
    const now = this.now()
    return this.components().map((c) => uptimeFor(c.id, incidents, days, now))
  }

  metrics(windowDays = 30) {
    return responseMetrics(this.listIncidents({ limit: 10_000 }), windowDays, this.now())
  }

  // ------------------------------------------------------------ writes

  private addTimeline(incidentId: number, kind: TimelineKind, message: string, author: string, isPublic = false) {
    this.db
      .prepare('INSERT INTO timeline (incident_id, at, kind, message, author, public) VALUES (?, ?, ?, ?, ?, ?)')
      .run(incidentId, this.now(), kind, message, author, isPublic ? 1 : 0)
  }

  private setAffected(incidentId: number, affected: AffectedComponent[]) {
    this.db.prepare('DELETE FROM incident_components WHERE incident_id = ?').run(incidentId)
    const insert = this.db.prepare('INSERT INTO incident_components (incident_id, component_id, impact) VALUES (?, ?, ?)')
    for (const a of affected) {
      const exists = this.db.prepare('SELECT 1 FROM components WHERE id = ?').get(a.componentId)
      if (!exists) throw new HttpError(400, `unknown component "${a.componentId}"`)
      insert.run(incidentId, a.componentId, a.impact)
    }
  }

  createIncident(input: {
    title: string
    severity: Severity
    source?: string
    fingerprint?: string | null
    affected?: AffectedComponent[]
    message?: string
    author: string
    public?: boolean
  }): IncidentWithTimeline {
    const id = this.tx(() => {
      const result = this.db
        .prepare(
          `INSERT INTO incidents (title, severity, status, source, fingerprint, alert_count, created_at, paging_started_at)
           VALUES (?, ?, 'investigating', ?, ?, ?, ?, ?)`,
        )
        .run(input.title, input.severity, input.source ?? 'manual', input.fingerprint ?? null, input.fingerprint ? 1 : 0, this.now(), this.now())
      const id = Number(result.lastInsertRowid)
      this.setAffected(id, input.affected ?? [])
      this.addTimeline(id, 'created', input.message ?? input.title, input.author, input.public ?? true)
      return id
    })
    this.escalate(id)
    this.onOpened(id)
    return this.getIncident(id)
  }

  acknowledge(id: number, by: string): IncidentWithTimeline {
    this.tx(() => {
      const inc = this.getIncident(id)
      if (inc.status === 'resolved') throw new HttpError(409, 'incident is already resolved')
      if (inc.acknowledgedAt) return
      this.db.prepare('UPDATE incidents SET acknowledged_at = ?, acknowledged_by = ? WHERE id = ?').run(this.now(), by, id)
      this.addTimeline(id, 'ack', `${by} acknowledged. Paging stopped.`, by)
    })
    return this.getIncident(id)
  }

  postUpdate(
    id: number,
    input: { status?: IncidentStatus; message: string; author: string; public?: boolean; severity?: Severity; affected?: AffectedComponent[] },
  ): IncidentWithTimeline {
    this.tx(() => {
      const inc = this.getIncident(id)
      if (inc.status === 'resolved') throw new HttpError(409, 'incident is resolved; open a new one instead')
      const status = input.status ?? inc.status
      const now = this.now()
      const mitigated = status === 'monitoring' || status === 'resolved'
      this.db
        .prepare(
          `UPDATE incidents SET status = ?, severity = ?,
             mitigated_at = CASE WHEN ? THEN COALESCE(mitigated_at, ?) ELSE NULL END,
             resolved_at = CASE WHEN ? = 'resolved' THEN ? ELSE NULL END
           WHERE id = ?`,
        )
        .run(status, input.severity ?? inc.severity, mitigated ? 1 : 0, now, status, now, id)
      if (input.affected) this.setAffected(id, input.affected)
      const kind: TimelineKind = status === 'resolved' ? 'resolved' : 'update'
      const prefix = status !== inc.status ? `[${status}] ` : ''
      this.addTimeline(id, kind, prefix + input.message, input.author, input.public ?? true)
    })
    return this.getIncident(id)
  }

  /** Webhook intake. Dedupes by fingerprint so a flapping check never opens ten incidents. */
  ingestAlert(alert: AlertPayload): { decision: AlertDecision; incident: IncidentWithTimeline | null } {
    const source = alert.source ?? 'webhook'
    const openRow = this.db
      .prepare('SELECT * FROM incidents WHERE fingerprint = ? AND resolved_at IS NULL')
      .get(alert.fingerprint) as Row | undefined
    const open = openRow ? this.toIncident(openRow) : null
    const decision = decideAlert(open, alert)
    const detail = alert.message ? `: ${alert.message}` : ''

    switch (decision.action) {
      case 'open':
        return {
          decision,
          incident: this.createIncident({
            title: alert.title,
            severity: decision.severity,
            source,
            fingerprint: alert.fingerprint,
            affected: decision.affected,
            message: `Alert from ${source}${detail}`,
            author: source,
            public: false,
          }),
        }
      case 'append':
        this.tx(() => {
          this.db.prepare('UPDATE incidents SET alert_count = alert_count + 1 WHERE id = ?').run(open!.id)
          this.addTimeline(open!.id, 'alert', `Still failing (alert #${open!.alertCount + 1})${detail}`, source)
        })
        return { decision, incident: this.getIncident(open!.id) }
      case 'reopen':
        this.tx(() => {
          this.db
            .prepare(
              `UPDATE incidents SET status = 'investigating', mitigated_at = NULL, alert_count = alert_count + 1,
                 acknowledged_at = NULL, acknowledged_by = NULL, escalation_level = 0, paging_started_at = ?
               WHERE id = ?`,
            )
            .run(this.now(), open!.id)
          this.addTimeline(open!.id, 'alert', `Failing again after recovery (flapping). Paging restarted${detail}`, source)
        })
        this.escalate(open!.id)
        this.onOpened(open!.id)
        return { decision, incident: this.getIncident(open!.id) }
      case 'recover':
        this.tx(() => {
          this.db
            .prepare(`UPDATE incidents SET status = 'monitoring', mitigated_at = COALESCE(mitigated_at, ?) WHERE id = ?`)
            .run(this.now(), open!.id)
          this.addTimeline(
            open!.id,
            'recovered',
            `${source} reports the check is passing again. Moved to monitoring; a responder resolves it.${detail}`,
            source,
          )
        })
        return { decision, incident: this.getIncident(open!.id) }
      case 'ignore':
        return { decision, incident: open ? this.getIncident(open.id) : null }
    }
  }

  /** Page whoever is due for one incident. */
  escalate(id: number): Page[] {
    const rotation = this.rotation()
    const responders = this.responders()
    const now = this.now()
    const pages: Page[] = []
    this.tx(() => {
      const inc = this.getIncident(id)
      const shift = this.shiftAt(now)
      for (const level of dueEscalations(inc, rotation, now)) {
        const responder = resolveTarget(rotation.escalation[level]!.target, shift, responders)
        if (!responder) continue
        const reason = level === 0 ? 'on call' : `no ack after ${rotation.escalation[level]!.afterMinutes} min`
        this.addTimeline(id, 'page', `Paged ${responder.name} (level ${level + 1}, ${reason})`, 'incident-desk')
        this.db.prepare('UPDATE incidents SET escalation_level = ? WHERE id = ?').run(level + 1, id)
        pages.push({ incidentId: id, level, responder })
      }
    })
    const inc = this.getIncident(id)
    for (const p of pages) this.onPage(p, inc)
    return pages
  }

  /** Called by the ticker. Escalates every open, unacknowledged incident that is due. */
  runEscalations(): Page[] {
    const ids = (
      this.db.prepare('SELECT id FROM incidents WHERE resolved_at IS NULL AND acknowledged_at IS NULL').all() as Row[]
    ).map((r) => Number(r.id))
    return ids.flatMap((id) => this.escalate(id))
  }
}
