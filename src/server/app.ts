import express, { type NextFunction, type Request, type Response } from 'express'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { componentStatus, uptimeFor } from './domain.ts'
import { postmortemDraft, signalReport } from './insights.ts'
import { createBriefer, heuristicBrief } from './brief.ts'
import { incidentContext } from './context.ts'
import { HttpError, type Store } from './store.ts'
import type { TriageNote } from '../shared/types.ts'

const severity = z.enum(['sev1', 'sev2', 'sev3'])
const status = z.enum(['investigating', 'identified', 'monitoring', 'resolved'])
const affected = z.array(
  z.object({ componentId: z.string().min(1), impact: z.enum(['degraded', 'partial_outage', 'major_outage']) }),
)
const author = z.string().trim().min(1).max(80)

const createIncident = z.object({
  title: z.string().trim().min(3).max(200),
  severity,
  affected: affected.default([]),
  message: z.string().trim().max(2000).optional(),
  author,
  public: z.boolean().default(true),
})
const postUpdate = z.object({
  status: status.optional(),
  message: z.string().trim().min(1).max(2000),
  author,
  public: z.boolean().default(true),
  severity: severity.optional(),
  affected: affected.optional(),
})
const alert = z.object({
  fingerprint: z.string().trim().min(1).max(200),
  status: z.enum(['failing', 'degraded', 'recovered']),
  title: z.string().trim().min(1).max(200),
  source: z.string().trim().max(60).optional(),
  severity: severity.optional(),
  componentId: z.string().optional(),
  message: z.string().max(2000).optional(),
})

export interface AppOptions {
  now?: () => number
  /** If set, POST /api/alerts requires `Authorization: Bearer <alertToken>`. */
  alertToken?: string
  staticDir?: string
  /** Runs the triage agent for an incident. Without it, triage endpoints return 404. */
  runTriage?: (incidentId: number) => Promise<TriageNote>
  /** Situation briefs. Defaults to the built-in engine. */
  briefer?: ReturnType<typeof createBriefer>
}

export function createApp(store: Store, opts: AppOptions = {}) {
  const now = opts.now ?? Date.now
  const app = express()
  app.use(express.json({ limit: '100kb' }))

  const id = (req: Request) => {
    const n = Number(req.params.id)
    if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'invalid incident id')
    return n
  }

  // ---------------------------------------------------------- responder API

  app.get('/api/summary', (_req, res) => {
    res.json({
      components: store.components(),
      open: store.listIncidents({ open: true }),
      onCall: store.shiftAt(now()),
      metrics: store.metrics(30),
    })
  })

  app.get('/api/components', (_req, res) => {
    res.json(store.components())
  })

  app.get('/api/incidents', (req, res) => {
    const state = String(req.query.state ?? 'all')
    const open = state === 'open' ? true : state === 'resolved' ? false : undefined
    res.json(store.listIncidents({ open, limit: Number(req.query.limit ?? 100) }))
  })

  app.post('/api/incidents', (req, res) => {
    const body = createIncident.parse(req.body)
    res.status(201).json(store.createIncident({ ...body, source: 'manual' }))
  })

  app.get('/api/incidents/:id', (req, res) => {
    res.json(store.getIncident(id(req)))
  })

  app.get('/api/incidents/:id/context', (req, res) => {
    const inc = store.getIncident(id(req))
    res.type('text/markdown').send(incidentContext(inc, store.components(), store.shiftAt(now()), now()))
  })

  app.get('/api/incidents/:id/postmortem', (req, res) => {
    res.type('text/markdown').send(postmortemDraft(store.getIncident(id(req)), store.components()))
  })

  app.get('/api/incidents/:id/triage', (req, res) => {
    store.getIncident(id(req)) // 404 if missing
    res.json(store.latestTriage(id(req)))
  })

  app.post('/api/incidents/:id/triage', async (req, res) => {
    if (!opts.runTriage) throw new HttpError(404, 'triage agent is not enabled')
    const inc = store.getIncident(id(req))
    if (inc.status === 'resolved') throw new HttpError(409, 'incident is resolved')
    res.json(await opts.runTriage(inc.id))
  })

  const briefer = opts.briefer ?? createBriefer({ engine: 'heuristic' })
  const baseBrief = (incId: number) => {
    const inc = store.getIncident(incId)
    const shift = store.shiftAt(now())
    return { inc, shift, base: heuristicBrief(inc, store.components(), shift, now(), store.latestTriage(incId)) }
  }

  app.get('/api/incidents/:id/brief', (req, res) => {
    const { inc, base } = baseBrief(id(req))
    res.json(briefer.current(inc, base))
  })

  app.post('/api/incidents/:id/brief', async (req, res) => {
    const { inc, shift, base } = baseBrief(id(req))
    res.json(await briefer.refresh(base, incidentContext(inc, store.components(), shift, now()), now()))
  })

  app.get('/api/signals', (req, res) => {
    const days = Math.min(365, Number(req.query.days ?? 30))
    res.json({ windowDays: days, checks: signalReport(store.allWithTimelines(), days, now()) })
  })

  app.post('/api/incidents/:id/ack', (req, res) => {
    const { by } = z.object({ by: author }).parse(req.body)
    res.json(store.acknowledge(id(req), by))
  })

  app.post('/api/incidents/:id/updates', (req, res) => {
    res.json(store.postUpdate(id(req), postUpdate.parse(req.body)))
  })

  app.get('/api/oncall', (req, res) => {
    res.json(store.onCall(Number(req.query.days ?? 14)))
  })

  app.post('/api/oncall/overrides', (req, res) => {
    const body = z
      .object({ responderId: z.string().min(1), start: z.number().int(), end: z.number().int(), reason: z.string().max(200).optional() })
      .parse(req.body)
    res.status(201).json(store.addOverride(body))
  })

  app.delete('/api/oncall/overrides/:id', (req, res) => {
    store.removeOverride(Number(req.params.id))
    res.status(204).end()
  })

  // ---------------------------------------------------------- alert intake

  app.post('/api/alerts', (req, res) => {
    if (opts.alertToken && req.get('authorization') !== `Bearer ${opts.alertToken}`) {
      throw new HttpError(401, 'missing or wrong alert token')
    }
    const { decision, incident } = store.ingestAlert(alert.parse(req.body))
    res.status(decision.action === 'open' ? 201 : 200).json({ action: decision.action, incidentId: incident?.id ?? null })
  })

  // ---------------------------------------------------------- public status page
  // Only incidents with at least one public update are shown, and only their public
  // entries. Alert-born incidents stay internal until a human writes to customers,
  // so a noisy check never puts a red banner on the status page by itself.

  app.get('/api/status', (_req, res) => {
    const all = store.listIncidents({ limit: 10_000 }).map((i) => store.getIncident(i.id))
    const published = all
      .map((i) => ({ ...i, timeline: i.timeline.filter((t) => t.public) }))
      .filter((i) => i.timeline.length > 0)
    const t = now()
    const components = store.components().map((c) => ({ ...c, status: componentStatus(c.id, published) }))
    const strip = ({ id, title, severity, status, createdAt, resolvedAt, affected, timeline }: (typeof published)[number]) => ({
      id, title, severity, status, createdAt, resolvedAt, affected,
      updates: timeline.map(({ at, kind, message }) => ({ at, kind, message })).reverse(),
    })
    res.json({
      generatedAt: t,
      components,
      uptime: components.map((c) => uptimeFor(c.id, published, 90, t)),
      active: published.filter((i) => i.status !== 'resolved').map(strip),
      recent: published
        .filter((i) => i.status === 'resolved' && i.resolvedAt! > t - 14 * 86_400_000)
        .map(strip),
    })
  })

  // ---------------------------------------------------------- web app

  const dist = opts.staticDir ?? resolve(import.meta.dirname, '../../dist')
  if (existsSync(dist)) {
    app.use(express.static(dist))
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(resolve(dist, 'index.html')))
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not found' })
  })

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'invalid request', issues: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) })
    } else if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message })
    } else {
      console.error(err)
      res.status(500).json({ error: 'internal error' })
    }
  })

  return app
}
