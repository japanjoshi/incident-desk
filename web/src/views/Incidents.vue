<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api, type Impact, type Severity } from '../api.ts'
import { ago, clock, duration, impactLabel, severityLabel, statusLabel } from '../format.ts'
import { me } from '../me.ts'
import { usePoll } from '../usePoll.ts'

const router = useRouter()
const { data, error, refresh } = usePoll(async () => {
  const [summary, resolved] = await Promise.all([api.summary(), api.incidents('resolved')])
  return { ...summary, resolved: resolved.slice(0, 6) }
})

const worst = computed<Impact>(() => {
  const order: Impact[] = ['operational', 'degraded', 'partial_outage', 'major_outage']
  return (data.value?.components ?? []).reduce<Impact>(
    (w, c) => (order.indexOf(c.status) > order.indexOf(w) ? c.status : w),
    'operational',
  )
})
const unacked = computed(() => data.value?.open.filter((i) => !i.acknowledgedAt).length ?? 0)
const componentName = (id: string) => data.value?.components.find((c) => c.id === id)?.name ?? id

// ------------------------------------------------ declare incident
const declareDialog = ref<HTMLDialogElement>()
const form = ref({ title: '', severity: 'sev2' as Severity, componentId: '', impact: 'partial_outage' as Exclude<Impact, 'operational'>, message: '', public: true })
const busy = ref(false)
const formError = ref<string | null>(null)

async function declare() {
  busy.value = true
  formError.value = null
  try {
    const inc = await api.create({
      title: form.value.title,
      severity: form.value.severity,
      affected: form.value.componentId ? [{ componentId: form.value.componentId, impact: form.value.impact }] : [],
      message: form.value.message || undefined,
      author: me.value,
      public: form.value.public,
    })
    declareDialog.value?.close()
    router.push(`/incidents/${inc.id}`)
  } catch (e) {
    formError.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

// ------------------------------------------------ simulate a monitor
const sim = ref({ componentId: 'api', severity: 'sev2' as Severity, status: 'failing' as 'failing' | 'degraded' | 'recovered' })
const simResult = ref<string | null>(null)
async function simulate() {
  const name = componentName(sim.value.componentId)
  const r = await api.alert({
    fingerprint: `check:${sim.value.componentId}`,
    status: sim.value.status,
    title: `${name} check failing`,
    source: 'checkly',
    componentId: sim.value.componentId,
    severity: sim.value.severity,
    message: sim.value.status === 'recovered' ? 'All locations passing' : 'HTTP 503 from 3 of 5 locations',
  })
  simResult.value = `${r.action}${r.incidentId ? ` → incident #${r.incidentId}` : ''}`
  await refresh()
}
</script>

<template>
  <main class="wrap stack">
    <div class="spread">
      <div>
        <h1>Incidents</h1>
        <p class="muted" style="margin: 2px 0 0">Alerts come in, incidents go out, someone is always on the hook.</p>
      </div>
      <div class="row">
        <button class="btn" @click="($refs.simDialog as HTMLDialogElement).showModal()">Simulate alert</button>
        <button class="btn primary" @click="declareDialog?.showModal()">Declare incident</button>
      </div>
    </div>

    <p v-if="error" class="error">Can't reach the API: {{ error }}</p>

    <template v-if="data">
      <section class="cards">
        <div class="panel card">
          <div class="label">System</div>
          <div class="big row"><span class="dot" :class="`i-${worst}`"></span><span :class="`t-${worst}`">{{ worst === 'operational' ? 'All systems operational' : impactLabel[worst] }}</span></div>
          <div class="faint">{{ data.open.length }} open · {{ unacked }} unacknowledged</div>
        </div>
        <RouterLink to="/on-call" class="panel card">
          <div class="label">On call now</div>
          <div class="big">{{ data.onCall.primary.name }}</div>
          <div class="faint">Secondary {{ data.onCall.secondary.name }} · hands over {{ clock(data.onCall.end) }}</div>
        </RouterLink>
        <div class="panel card">
          <div class="label">Last {{ data.metrics.windowDays }} days</div>
          <div class="big">{{ data.metrics.incidents }} incident{{ data.metrics.incidents === 1 ? '' : 's' }}</div>
          <div class="faint">
            Median ack {{ data.metrics.mttaMinutes ?? '–' }}m · median mitigate {{ data.metrics.mttmMinutes ?? '–' }}m
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2>Open</h2><span class="faint">refreshes every 5s</span></div>
        <div v-if="data.open.length === 0" class="empty">Nothing open. Try <b>Simulate alert</b> to see the flow.</div>
        <RouterLink v-for="i in data.open" :key="i.id" :to="`/incidents/${i.id}`" class="inc" :class="{ unacked: !i.acknowledgedAt }">
          <span class="badge" :class="i.severity">{{ severityLabel[i.severity] }}</span>
          <div class="inc-main">
            <div class="inc-title">{{ i.title }}</div>
            <div class="faint">
              #{{ i.id }} · {{ i.source }} · opened {{ ago(i.createdAt) }}
              <template v-if="i.alertCount > 1"> · {{ i.alertCount }} alerts</template>
              <template v-if="i.affected.length"> · {{ i.affected.map((a) => componentName(a.componentId)).join(', ') }}</template>
            </div>
          </div>
          <span v-if="!i.acknowledgedAt" class="badge sev1 pulse">Paging · level {{ i.escalationLevel }}</span>
          <span v-else class="faint ack">Ack'd by {{ i.acknowledgedBy }}</span>
          <span class="badge" :class="`st-${i.status}`">{{ statusLabel[i.status] }}</span>
        </RouterLink>
      </section>

      <div class="grid two">
        <section class="panel">
          <div class="panel-head"><h2>Components</h2></div>
          <div v-for="c in data.components" :key="c.id" class="comp">
            <span>{{ c.name }} <span class="faint">· {{ c.group }}</span></span>
            <span class="row" :class="`t-${c.status}`"><span class="dot" :class="`i-${c.status}`"></span>{{ impactLabel[c.status] }}</span>
          </div>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>Recently resolved</h2></div>
          <div v-if="data.resolved.length === 0" class="empty">None yet.</div>
          <RouterLink v-for="i in data.resolved" :key="i.id" :to="`/incidents/${i.id}`" class="comp">
            <span class="row" style="flex-wrap: nowrap; min-width: 0">
              <span class="badge" :class="i.severity">{{ severityLabel[i.severity] }}</span>
              <span class="ellipsis">{{ i.title }}</span>
            </span>
            <span class="faint nowrap">{{ ago(i.createdAt) }} · {{ duration((i.mitigatedAt ?? i.resolvedAt!) - i.createdAt) }}</span>
          </RouterLink>
        </section>
      </div>
    </template>

    <dialog ref="declareDialog">
      <form class="panel-body stack" @submit.prevent="declare">
        <h2>Declare an incident</h2>
        <div><label for="t">What's happening?</label><input id="t" v-model="form.title" required minlength="3" placeholder="Checkout API returning 500s" /></div>
        <div class="grid two">
          <div>
            <label for="s">Severity</label>
            <select id="s" v-model="form.severity">
              <option value="sev1">SEV1 · major, customer-facing</option>
              <option value="sev2">SEV2 · partial impact</option>
              <option value="sev3">SEV3 · minor or degraded</option>
            </select>
          </div>
          <div>
            <label for="c">Affected component</label>
            <select id="c" v-model="form.componentId">
              <option value="">None yet</option>
              <option v-for="c in data?.components" :key="c.id" :value="c.id">{{ c.name }}</option>
            </select>
          </div>
        </div>
        <div v-if="form.componentId">
          <label for="im">Impact</label>
          <select id="im" v-model="form.impact">
            <option value="degraded">Degraded performance</option>
            <option value="partial_outage">Partial outage</option>
            <option value="major_outage">Major outage</option>
          </select>
        </div>
        <div><label for="m">First update</label><textarea id="m" v-model="form.message" placeholder="What customers will read. Keep it short and factual."></textarea></div>
        <label class="check"><input v-model="form.public" type="checkbox" /> Publish to the status page</label>
        <p v-if="formError" class="error">{{ formError }}</p>
        <div class="row" style="justify-content: flex-end">
          <button type="button" class="btn" @click="declareDialog?.close()">Cancel</button>
          <button class="btn danger" :disabled="busy">Declare and page on-call</button>
        </div>
      </form>
    </dialog>

    <dialog ref="simDialog">
      <form class="panel-body stack" @submit.prevent="simulate">
        <h2>Simulate a monitor</h2>
        <p class="muted" style="margin: 0">
          Sends the same payload a monitoring tool would POST to <code>/api/alerts</code>. Send "failing" twice to see
          deduplication, then "recovered", then "failing" again to see flap handling.
        </p>
        <div class="grid three">
          <div>
            <label for="sc">Check on</label>
            <select id="sc" v-model="sim.componentId">
              <option v-for="c in data?.components" :key="c.id" :value="c.id">{{ c.name }}</option>
            </select>
          </div>
          <div>
            <label for="ss">State</label>
            <select id="ss" v-model="sim.status"><option>failing</option><option>degraded</option><option>recovered</option></select>
          </div>
          <div>
            <label for="sv">Severity</label>
            <select id="sv" v-model="sim.severity"><option value="sev1">SEV1</option><option value="sev2">SEV2</option><option value="sev3">SEV3</option></select>
          </div>
        </div>
        <p v-if="simResult" class="mono">→ {{ simResult }}</p>
        <div class="row" style="justify-content: flex-end">
          <button type="button" class="btn" @click="($refs.simDialog as HTMLDialogElement).close()">Close</button>
          <button class="btn primary">Send alert</button>
        </div>
      </form>
    </dialog>
  </main>
</template>

<style scoped>
.cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
.card { padding: 14px 16px; display: block; }
.card .label { font-size: 12px; font-weight: 650; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
.card .big { font-size: 17px; font-weight: 700; margin: 4px 0 2px; }
.two { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.inc { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-top: 1px solid var(--line); }
.panel-head + .inc { border-top: 0; }
.inc:hover, .comp:hover { background: var(--bg); }
.inc.unacked { box-shadow: inset 3px 0 0 var(--crit); }
.inc-main { flex: 1; min-width: 0; }
.inc-title { font-weight: 600; }
.ack { font-size: 13px; }
.comp { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 4px 12px; padding: 10px 16px; border-top: 1px solid var(--line); }
.panel-head + .comp { border-top: 0; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nowrap { white-space: nowrap; font-size: 13px; }
@media (max-width: 760px) {
  .cards, .two, .three { grid-template-columns: minmax(0, 1fr); }
  .inc { flex-wrap: wrap; gap: 8px; }
  .inc-main { order: -1; flex: 1 1 100%; }
}
</style>
