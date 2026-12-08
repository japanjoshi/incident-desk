import type {
  Override, SignalRow, SituationBrief, TriageNote,
  AffectedComponent, Component, ComponentUptime, Impact, Incident, IncidentStatus, IncidentWithTimeline,
  Responder, ResponseMetrics, Rotation, Severity, Shift,
} from '../../src/shared/types.ts'

export type * from '../../src/shared/types.ts'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.issues?.join(', ') ?? body.error ?? `${res.status} ${res.statusText}`)
  }
  return res.json() as Promise<T>
}
const post = <T>(path: string, body: unknown) => request<T>(path, { method: 'POST', body: JSON.stringify(body) })

export interface PublicIncident {
  id: number
  title: string
  severity: Severity
  status: IncidentStatus
  createdAt: number
  resolvedAt: number | null
  affected: AffectedComponent[]
  updates: { at: number; kind: string; message: string }[]
}

export const api = {
  summary: () =>
    request<{ components: Component[]; open: Incident[]; onCall: Shift; metrics: ResponseMetrics }>('/api/summary'),
  incidents: (state: 'open' | 'resolved' | 'all' = 'all') => request<Incident[]>(`/api/incidents?state=${state}`),
  incident: (id: number) => request<IncidentWithTimeline>(`/api/incidents/${id}`),
  context: async (id: number) => (await fetch(`/api/incidents/${id}/context`)).text(),
  create: (body: { title: string; severity: Severity; affected: AffectedComponent[]; message?: string; author: string; public: boolean }) =>
    post<IncidentWithTimeline>('/api/incidents', body),
  ack: (id: number, by: string) => post<IncidentWithTimeline>(`/api/incidents/${id}/ack`, { by }),
  update: (id: number, body: { status?: IncidentStatus; message: string; author: string; public: boolean; affected?: AffectedComponent[] }) =>
    post<IncidentWithTimeline>(`/api/incidents/${id}/updates`, body),
  alert: (body: { fingerprint: string; status: 'failing' | 'degraded' | 'recovered'; title: string; source: string; componentId?: string; severity?: Severity; message?: string }) =>
    post<{ action: string; incidentId: number | null }>('/api/alerts', body),
  onCall: (days = 14) =>
    request<{ rotation: Rotation; responders: Responder[]; current: Shift; shifts: Shift[]; overrides: Override[] }>(`/api/oncall?days=${days}`),
  addOverride: (body: { responderId: string; start: number; end: number; reason?: string }) => post<Override>('/api/oncall/overrides', body),
  removeOverride: async (id: number) => {
    const res = await fetch(`/api/oncall/overrides/${id}`, { method: 'DELETE' })
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
  },
  triage: (id: number) => request<TriageNote | null>(`/api/incidents/${id}/triage`),
  rerunTriage: (id: number) => post<TriageNote>(`/api/incidents/${id}/triage`, {}),
  brief: (id: number) => request<SituationBrief>(`/api/incidents/${id}/brief`),
  refreshBrief: (id: number) => post<SituationBrief>(`/api/incidents/${id}/brief`, {}),
  postmortem: async (id: number) => (await fetch(`/api/incidents/${id}/postmortem`)).text(),
  signals: (days = 30) => request<{ windowDays: number; checks: SignalRow[] }>(`/api/signals?days=${days}`),
  status: () =>
    request<{ generatedAt: number; components: Component[]; uptime: ComponentUptime[]; active: PublicIncident[]; recent: PublicIncident[] }>('/api/status'),
}

export type { Impact }
