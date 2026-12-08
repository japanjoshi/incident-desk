<script setup lang="ts">
import { computed } from 'vue'
import { api, type Impact, type UptimeDay } from '../api.ts'
import { clock, impactLabel, statusLabel } from '../format.ts'
import { usePoll } from '../usePoll.ts'

const { data, error } = usePoll(() => api.status(), 30_000)

const order: Impact[] = ['operational', 'degraded', 'partial_outage', 'major_outage']
const overall = computed<Impact>(() =>
  (data.value?.components ?? []).reduce<Impact>((w, c) => (order.indexOf(c.status) > order.indexOf(w) ? c.status : w), 'operational'),
)
const banner = computed(() =>
  overall.value === 'operational'
    ? 'All systems operational'
    : overall.value === 'degraded'
      ? 'Some systems are degraded'
      : overall.value === 'partial_outage'
        ? 'Partial outage'
        : 'Major outage',
)
const groups = computed(() => {
  const out = new Map<string, NonNullable<typeof data.value>['components']>()
  for (const c of data.value?.components ?? []) out.set(c.group, [...(out.get(c.group) ?? []), c])
  return [...out]
})
const uptime = (id: string) => data.value?.uptime.find((u) => u.componentId === id)
const name = (id: string) => data.value?.components.find((c) => c.id === id)?.name ?? id

function tip(d: UptimeDay) {
  const date = new Date(d.date + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
  return d.impact === 'operational' ? `${date}: no incidents` : `${date}: ${impactLabel[d.impact]}${d.downtimeMinutes ? `, ${d.downtimeMinutes} min` : ''}`
}
</script>

<template>
  <div class="sp">
    <div class="sp-wrap">
      <header class="sp-head">
        <div class="brand"><span class="logo"></span>Acme Platform Status</div>
        <a href="/" class="faint">Responder view →</a>
      </header>

      <p v-if="error" class="error">This page couldn't load the latest status. {{ error }}</p>

      <template v-if="data">
        <div class="banner" :class="`b-${overall}`">
          <span class="dot" :class="`i-${overall}`"></span>
          <strong>{{ banner }}</strong>
          <span class="updated">Updated {{ clock(data.generatedAt) }}</span>
        </div>

        <section v-for="i in data.active" :key="i.id" class="panel active">
          <div class="panel-body">
            <div class="row" style="justify-content: space-between">
              <h2>{{ i.title }}</h2>
              <span class="badge" :class="`st-${i.status}`">{{ statusLabel[i.status] }}</span>
            </div>
            <p v-if="i.affected.length" class="faint" style="margin: 4px 0 0">
              Affects {{ i.affected.map((a) => name(a.componentId)).join(', ') }}
            </p>
            <ol class="updates">
              <li v-for="(u, n) in i.updates" :key="n">
                <div class="msg">{{ u.message.replace(/^\[\w+\] /, '') }}</div>
                <div class="faint when">{{ clock(u.at) }}</div>
              </li>
            </ol>
          </div>
        </section>

        <section v-for="[group, comps] in groups" :key="group" class="panel">
          <div class="panel-head"><h2>{{ group }}</h2></div>
          <div v-for="c in comps" :key="c.id" class="comp">
            <div class="spread">
              <span style="font-weight: 600">{{ c.name }}</span>
              <span class="row" :class="`t-${c.status}`"><span class="dot" :class="`i-${c.status}`"></span>{{ impactLabel[c.status] }}</span>
            </div>
            <div class="bars" role="img" :aria-label="`${c.name}: ${uptime(c.id)?.uptimePercent}% uptime over 90 days`">
              <span v-for="d in uptime(c.id)?.days" :key="d.date" :class="`i-${d.impact}`" :title="tip(d)"></span>
            </div>
            <div class="spread faint scale"><span>90 days ago</span><span>{{ uptime(c.id)?.uptimePercent.toFixed(2) }}% uptime</span><span>Today</span></div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>Past incidents</h2><span class="faint">last 14 days</span></div>
          <div v-if="!data.recent.length" class="empty">No incidents in the last 14 days.</div>
          <div v-for="i in data.recent" :key="i.id" class="comp">
            <div style="font-weight: 600">{{ i.title }}</div>
            <div class="msg">{{ i.updates[0]?.message.replace(/^\[\w+\] /, '') }}</div>
            <div class="faint when">{{ clock(i.createdAt) }} – {{ clock(i.resolvedAt!) }}</div>
          </div>
        </section>
      </template>
      <footer class="faint">Powered by Incident Desk</footer>
    </div>
  </div>
</template>

<style scoped>
.sp { min-height: 100vh; }
.sp-wrap { max-width: 760px; margin: 0 auto; padding: 28px 16px 48px; display: grid; gap: 18px; }
.sp-head { display: flex; justify-content: space-between; align-items: center; }
.brand { display: flex; align-items: center; gap: 10px; font-size: 18px; font-weight: 750; }
.logo { width: 22px; height: 22px; border-radius: 6px; background: linear-gradient(135deg, var(--accent), #8b5cf6); }
.banner { display: flex; align-items: center; gap: 10px; padding: 16px 18px; border-radius: var(--radius); font-size: 16px; }
.banner .updated { margin-left: auto; font-size: 13px; opacity: .8; }
.b-operational { background: var(--ok-bg); color: var(--ok); }
.b-degraded { background: var(--warn-bg); color: var(--warn); }
.b-partial_outage { background: var(--bad-bg); color: var(--bad); }
.b-major_outage { background: var(--crit-bg); color: var(--crit); }
.active { border-left: 4px solid var(--bad); }
.updates { list-style: none; margin: 12px 0 0; padding: 0; }
.updates li { padding: 10px 0; border-top: 1px solid var(--line); }
.msg { white-space: pre-wrap; }
.when { font-size: 12.5px; }
.comp { padding: 14px 16px; border-top: 1px solid var(--line); }
.panel-head + .comp { border-top: 0; }
.bars { display: flex; gap: 2px; height: 30px; margin: 10px 0 4px; }
.bars span { flex: 1; border-radius: 2px; min-width: 2px; }
.bars span:hover { opacity: .7; }
.scale { font-size: 12px; }
footer { text-align: center; font-size: 12px; }
@media (max-width: 600px) {
  .bars span:nth-child(-n + 60) { display: none; }
  .scale span:first-child { visibility: hidden; }
  .banner .updated { display: none; }
}
</style>
