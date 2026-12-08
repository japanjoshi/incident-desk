# Incident Desk

Incident response, on-call and a public status page in one small app. Alerts come in, incidents
go out, and someone is always on the hook.

Built with TypeScript, Node, Vue 3 and SQLite, with Claude Code as the main way of working.

- **Alert intake**: any monitor can `POST /api/alerts`. Alerts are deduplicated by fingerprint,
  so a check failing 40 times opens one incident, not 40.
- **Paging and escalation**: primary on call is paged right away, the secondary after 5 minutes
  without an ack, then the engineering manager after 15. Paging stops the moment anyone acknowledges.
- **On-call rotation**: weekly shifts with automatic handover, and a view of who is on call next.
- **Status page**: public component status, 90-day uptime bars, and incident updates written for
  customers.
- **Triage agent**: the moment an incident opens (after paging, never before), an agent reads the
  briefing, finds similar past incidents and what fixed them, and leaves an internal note: summary,
  likely cause, next steps and a draft customer update. It never acknowledges, changes status or
  publishes. Built-in analysis works offline; set `TRIAGE_ENGINE=claude` to use Claude.
- **Where we are**: a live brief on every incident that answers what everyone joining asks: what
  do we know, what are we doing, what should happen next, and what we still don't know. It's
  rebuilt from the timeline on every read, so it never goes stale, and it nudges on the things that
  slip at 3am: nobody owns it, customers haven't heard from us in 30 minutes, investigating for 30
  minutes with no cause (pull in the secondary), stable long enough to resolve. Like triage, it
  only suggests. With `TRIAGE_ENGINE=claude`, **Refresh** asks Claude to rewrite it; that version is
  kept until the timeline changes.
- **Postmortem drafts**: a blameless draft built from the timeline, with time to acknowledge,
  mitigate and resolve, what went well and badly against targets, and gaps for people to fill.
- **Signals**: which checks are worth waking someone for. Flags checks that flap or keep opening
  incidents that fix themselves, with advice on what to change.
- **On-call overrides**: "I'll cover Tuesday night". Escalation pages whoever is actually covering.
- **Agent-ready**: every incident has a plain-text briefing (`GET /api/incidents/:id/context`),
  and the `ir` CLI does everything the UI does, with `--json` output, so an AI agent can triage
  from a terminal.

## Run it

Requires Node 22.13 or newer (it uses the built-in `node:sqlite`, so there's no database to set up).

```bash
npm install
npm run build
npm start            # http://localhost:4400 (responder view) and /status (public page)
```

On first start it seeds a demo platform: six components, a four-person weekly rotation, and a few
past incidents so the uptime bars have history. Delete `incident-desk.db` to start over.

For development with hot reload, run `npm run dev` (Vite on :5173, proxied to the API on :4400).

```bash
npm test             # 40 tests: dedup, flapping, escalation, overrides, uptime, triage, briefs, postmortems, signals
npm run typecheck
```

### Claude triage (optional)

```bash
ant auth login       # or set ANTHROPIC_API_KEY
TRIAGE_ENGINE=claude npm start
```

The Claude engine uses `claude-opus-5-5` with structured output, so the note always has the same
shape. If Claude is unavailable, slow (60 s timeout) or declines, the built-in note is used and the
reason is shown. Paging never waits for triage.

## Try the flow

In the UI, use **Simulate alert**, or from a terminal:

```bash
npm run ir -- alert --fingerprint check:api --status failing --title "API check failing" --component api --severity sev1
npm run ir -- alert --fingerprint check:api --status failing --title "API check failing"   # deduped
npm run ir -- list
npm run ir -- ack 11 --as "Lena Fischer"
npm run ir -- update 11 --status identified -m "Bad gateway config. Rolling back."
npm run ir -- alert --fingerprint check:api --status recovered --title "API check"        # -> monitoring
npm run ir -- resolve 11 -m "Rollback done; stable for 30 minutes."
npm run ir -- context 11     # the briefing an agent would read
npm run ir -- triage 11      # the triage agent's note
npm run ir -- brief 11       # what we know, what we're doing, what's next
npm run ir -- postmortem 11  # blameless draft, Markdown
npm run ir -- signals       # noisy and flapping checks
```

## Design decisions

These are the calls I'd want a reviewer to push back on.

1. **Recovery moves an incident to _monitoring_, never to _resolved_.** A check that passes once
   hasn't proven anything. A human resolves. If the check fails again while the incident is in
   monitoring, it reopens the same incident (flapping) instead of opening a new one, and paging
   restarts from that moment.
2. **One open incident per fingerprint, enforced by the database.** A partial unique index
   (`WHERE resolved_at IS NULL`) backs up the application logic, so two alerts arriving at once
   can't both open an incident.
3. **Alert-born incidents stay off the status page until a person writes to customers.** Alerts
   are signals for responders; the status page is a promise to customers. A noisy check should
   never put a red banner in front of customers by itself. Public component status and uptime are
   computed only from incidents that have a public update, and internal entries (alerts, pages,
   internal notes) are never sent to the public endpoint. There's a test for this.
4. **Downtime ends at mitigation, not resolution.** Uptime is measured from when an incident opens
   until it first reaches monitoring or resolved. Partial outages count as 30% downtime, a common
   status-page convention. Degraded performance shows on the bars but doesn't count as downtime.
5. **Overdue escalations fire together.** If the escalation ticker was down for 20 minutes, every
   level that's due is paged on the next tick, so a page is never delayed further than it already is.
6. **Notification failures never block incident handling.** Pages go to the log and, optionally,
   to `NOTIFY_WEBHOOK_URL`. If delivery fails it's logged; the incident still opens and escalates.
7. **The triage agent advises; it never acts.** It runs after paging so it can't delay a page,
   its note is internal, and the draft customer update only reaches the status page if a person
   chooses "Use as draft" and posts it. This is the boundary I'd keep as agents take on more of
   on-call: let them gather and suggest at 3am, keep the decisions that affect customers human.
8. **The brief is computed, not stored.** Notes that someone has to keep up to date go stale
   during exactly the incidents where they matter most. The built-in brief is rebuilt from the
   timeline on every read, and a Claude brief is shown only while the timeline hasn't moved on
   since it was written; after that the UI says so and shows the built-in one.
9. **Postmortems state targets.** "Acknowledged in 8 min (target: 5 min)" is more useful than a
   number alone, and it keeps the review about the system, not the person.
10. **Overrides win over the rotation, newest first.** If the person covering was the secondary,
   the scheduled primary becomes secondary, so nobody is paged twice for the same incident.
11. **Decisions are pure functions.** `src/server/domain.ts` holds every rule (dedup, escalation,
   rotation, uptime) with no I/O, which is why it's easy to test against a fake clock.

## API

| Method | Path | |
| --- | --- | --- |
| `POST` | `/api/alerts` | `{ fingerprint, status: failing\|degraded\|recovered, title, source?, severity?, componentId?, message? }`. Set `ALERT_TOKEN` to require `Authorization: Bearer …` |
| `GET` | `/api/incidents?state=open\|resolved\|all` | |
| `POST` | `/api/incidents` | declare manually |
| `GET` | `/api/incidents/:id` | with timeline |
| `GET` | `/api/incidents/:id/context` | Markdown briefing for agents |
| `POST` | `/api/incidents/:id/ack` | `{ by }` |
| `POST` | `/api/incidents/:id/updates` | `{ status?, message, author, public? }` |
| `GET` | `/api/oncall?days=14` | current and upcoming shifts |
| `GET` | `/api/status` | public status page data (public entries only) |
| `GET` | `/api/summary` | dashboard data incl. median time to ack and to mitigate |
| `GET` / `POST` | `/api/incidents/:id/triage` | latest triage note / re-run the agent |
| `GET` / `POST` | `/api/incidents/:id/brief` | live situation brief / ask the configured engine to rewrite it |
| `GET` | `/api/incidents/:id/postmortem` | Markdown postmortem draft |
| `GET` | `/api/signals?days=30` | alert-quality report per check |
| `POST` / `DELETE` | `/api/oncall/overrides[/:id]` | `{ responderId, start, end, reason? }` |

## What I'd build next

- Real notification channels (Slack, SMS, voice) with delivery receipts, and retrying a page that
  wasn't delivered.
- Per-service escalation policies.
- Give the triage agent tools: recent deploys, logs and traces for the affected service, so its
  likely cause is based on evidence, not only history.
- Live updates over server-sent events instead of polling.
