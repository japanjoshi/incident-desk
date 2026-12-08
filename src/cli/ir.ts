#!/usr/bin/env -S npx tsx
// `ir`: the incident CLI. Built for humans in a terminal and for coding agents alike:
// every command takes flags (no prompts), prints short text by default, and --json for machines.
import { parseArgs } from 'node:util'
import type { Incident, IncidentWithTimeline, Shift, SignalRow, SituationBrief, TriageNote } from '../shared/types.ts'

const BASE = process.env.IR_URL ?? 'http://localhost:4400'
const ME = process.env.IR_AS ?? process.env.USER ?? 'cli'

const HELP = `ir - incident response from the terminal

  ir list [--all]                         open incidents (or all with --all)
  ir show <id>                            incident with its timeline
  ir context <id>                         plain-text briefing for an agent or a late joiner
  ir declare --title T --severity sev1|sev2|sev3 [--component ID --impact degraded|partial_outage|major_outage] [--message M] [--internal]
  ir ack <id>                             take ownership and stop paging
  ir update <id> --message M [--status investigating|identified|monitoring|resolved] [--internal]
  ir resolve <id> --message M
  ir alert --fingerprint F --status failing|degraded|recovered --title T [--component ID] [--severity S]
  ir oncall                               who is on call now
  ir brief <id> [--rerun]                 where are we: what we know, what we're doing, what's next
  ir triage <id> [--rerun]                the triage agent's note (re-run it with --rerun)
  ir postmortem <id>                      blameless postmortem draft (Markdown)
  ir signals                              which checks are noisy or flapping

Options: --as NAME (default $IR_AS or $USER), --json, IR_URL (default ${BASE})`

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    all: { type: 'boolean' },
    rerun: { type: 'boolean' },
    json: { type: 'boolean' },
    internal: { type: 'boolean' },
    as: { type: 'string' },
    title: { type: 'string' },
    severity: { type: 'string' },
    component: { type: 'string' },
    impact: { type: 'string' },
    message: { type: 'string', short: 'm' },
    status: { type: 'string' },
    fingerprint: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
})

const author = flags.as ?? ME

async function call<T>(path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(BASE + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...(process.env.ALERT_TOKEN ? { authorization: `Bearer ${process.env.ALERT_TOKEN}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    fail(`can't reach ${BASE}. Is the server running? (npm start)`)
  }
  const text = await res.text()
  if (!res.ok) {
    let msg = text
    try {
      const j = JSON.parse(text)
      msg = j.issues?.join(', ') ?? j.error ?? text
    } catch {}
    fail(`${res.status}: ${msg}`)
  }
  return (res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) as T
}

function fail(msg: string): never {
  console.error(`ir: ${msg}`)
  process.exit(1)
}

function need(v: string | undefined, name: string): string {
  if (!v) fail(`missing --${name}`)
  return v
}

function idArg(): number {
  const id = Number(positionals[1])
  if (!Number.isInteger(id) || id <= 0) fail('expected an incident id, e.g. `ir show 12`')
  return id
}

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60_000)
  return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`
}

function line(i: Incident) {
  const ack = i.acknowledgedAt ? `ack:${i.acknowledgedBy}` : 'UNACKED'
  return `#${String(i.id).padEnd(4)} ${i.severity.toUpperCase()}  ${i.status.padEnd(13)} ${ack.padEnd(18)} ${ago(i.createdAt).padStart(4)}  ${i.title}`
}

function print(data: unknown, text: () => string) {
  console.log(flags.json ? JSON.stringify(data, null, 2) : text())
}

const commands: Record<string, () => Promise<void>> = {
  async list() {
    const list = await call<Incident[]>(`/api/incidents?state=${flags.all ? 'all' : 'open'}`)
    print(list, () => (list.length ? list.map(line).join('\n') : 'No open incidents.'))
  },
  async show() {
    const i = await call<IncidentWithTimeline>(`/api/incidents/${idArg()}`)
    print(i, () =>
      [line(i), '', ...i.timeline.map((t) => `  ${new Date(t.at).toISOString().slice(5, 16).replace('T', ' ')}  ${t.kind.padEnd(9)} ${t.public ? 'pub ' : '    '}${t.author}: ${t.message}`)].join('\n'),
    )
  },
  async context() {
    process.stdout.write(await call<string>(`/api/incidents/${idArg()}/context`))
  },
  async declare() {
    const i = await call<IncidentWithTimeline>('/api/incidents', {
      title: need(flags.title, 'title'),
      severity: need(flags.severity, 'severity'),
      affected: flags.component ? [{ componentId: flags.component, impact: flags.impact ?? 'partial_outage' }] : [],
      message: flags.message,
      author,
      public: !flags.internal,
    })
    print(i, () => `Declared #${i.id}. On-call has been paged.`)
  },
  async ack() {
    const i = await call<IncidentWithTimeline>(`/api/incidents/${idArg()}/ack`, { by: author })
    print(i, () => `#${i.id} acknowledged by ${i.acknowledgedBy}.`)
  },
  async update() {
    const i = await call<IncidentWithTimeline>(`/api/incidents/${idArg()}/updates`, {
      status: flags.status,
      message: need(flags.message, 'message'),
      author,
      public: !flags.internal,
    })
    print(i, () => `#${i.id} is now ${i.status}.`)
  },
  async resolve() {
    const i = await call<IncidentWithTimeline>(`/api/incidents/${idArg()}/updates`, {
      status: 'resolved',
      message: need(flags.message, 'message'),
      author,
      public: !flags.internal,
    })
    print(i, () => `#${i.id} resolved.`)
  },
  async alert() {
    const r = await call<{ action: string; incidentId: number | null }>('/api/alerts', {
      fingerprint: need(flags.fingerprint, 'fingerprint'),
      status: need(flags.status, 'status'),
      title: need(flags.title, 'title'),
      source: 'cli',
      componentId: flags.component,
      severity: flags.severity,
      message: flags.message,
    })
    print(r, () => `${r.action}${r.incidentId ? ` #${r.incidentId}` : ''}`)
  },
  async triage() {
    const id = idArg()
    const n = flags.rerun
      ? await call<TriageNote>(`/api/incidents/${id}/triage`, {})
      : await call<TriageNote | null>(`/api/incidents/${id}/triage`)
    if (!n) fail(`no triage note for #${id} yet (try --rerun)`)
    print(n, () =>
      [
        `${n.engine === 'claude' ? 'Claude' : 'Built-in analysis'}${n.fallbackReason ? ` (${n.fallbackReason})` : ''}`,
        '',
        n.summary,
        ...(n.likelyCause ? ['', `Likely cause: ${n.likelyCause}`] : []),
        '',
        'Next steps:',
        ...n.nextSteps.map((s, i) => `  ${i + 1}. ${s}`),
        ...(n.similar.length ? ['', 'Similar:', ...n.similar.map((s) => `  #${s.id} ${s.title} (${s.daysAgo}d ago)`)] : []),
        '',
        `Draft public update: ${n.suggestedPublicUpdate}`,
      ].join('\n'),
    )
  },
  async brief() {
    const id = idArg()
    const b = flags.rerun
      ? await call<SituationBrief>(`/api/incidents/${id}/brief`, {})
      : await call<SituationBrief>(`/api/incidents/${id}/brief`)
    const section = (title: string, items: string[]) => (items.length ? ['', title, ...items.map((i) => `  - ${i}`)] : [])
    print(b, () =>
      [
        b.headline,
        `(${b.engine === 'claude' ? 'Claude' : 'built-in'}${b.fallbackReason ? `; ${b.fallbackReason}` : ''}${b.aiOutdated ? '; the Claude brief is out of date, use --rerun' : ''})`,
        ...section('What we know', b.known),
        ...section(b.headline.startsWith('Resolved') ? 'Who worked on it' : "What we're doing", b.doing),
        ...section('Suggested next', b.suggestions.map((s) => `${s.urgent ? '[now] ' : ''}${s.text}`)),
        ...section('Open questions', b.openQuestions),
      ].join('\n'),
    )
  },
  async postmortem() {
    process.stdout.write(await call<string>(`/api/incidents/${idArg()}/postmortem`))
  },
  async signals() {
    const r = await call<{ windowDays: number; checks: SignalRow[] }>('/api/signals')
    print(r, () =>
      r.checks.length
        ? r.checks.map((c) => `${c.verdict.toUpperCase().padEnd(9)} ${c.fingerprint.padEnd(28)} ${c.incidents} incidents, ${c.flaps} flaps, ${c.selfResolved} self-resolved\n          ${c.advice}`).join('\n')
        : `No alert-driven incidents in the last ${r.windowDays} days.`,
    )
  },
  async oncall() {
    const r = await call<{ current: Shift }>('/api/oncall?days=1')
    print(r.current, () => `Primary: ${r.current.primary.name}\nSecondary: ${r.current.secondary.name}\nUntil: ${new Date(r.current.end).toISOString()}`)
  },
}

const cmd = positionals[0]
if (!cmd || flags.help || !commands[cmd]) {
  console.log(HELP)
  process.exit(cmd && !flags.help ? 1 : 0)
}
await commands[cmd]()
