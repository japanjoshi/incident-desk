<script setup lang="ts">
import { computed, ref } from 'vue'
import { api } from '../api.ts'
import { usePoll } from '../usePoll.ts'

const days = ref(30)
const { data, error, refresh } = usePoll(() => api.signals(days.value), 30_000)
const worth = computed(() => data.value?.checks.filter((c) => c.verdict !== 'healthy').length ?? 0)
const wasted = computed(() =>
  (data.value?.checks ?? []).filter((c) => c.verdict !== 'healthy').reduce((n, c) => n + c.selfResolved, 0),
)
const label = { healthy: 'Healthy', noisy: 'Noisy', flapping: 'Flapping' }
</script>

<template>
  <main class="wrap stack">
    <div class="spread">
      <div>
        <h1>Signals</h1>
        <p class="muted" style="margin: 2px 0 0">Which checks are worth waking someone up for.</p>
      </div>
      <label class="row" style="margin: 0">
        <span>Window</span>
        <select v-model.number="days" style="width: auto" @change="refresh">
          <option :value="7">7 days</option>
          <option :value="30">30 days</option>
          <option :value="90">90 days</option>
        </select>
      </label>
    </div>
    <p v-if="error" class="error">{{ error }}</p>

    <template v-if="data">
      <section class="panel callout" :class="{ ok: worth === 0 }">
        <template v-if="worth === 0">Every check that paged someone in the last {{ data.windowDays }} days led to real work.</template>
        <template v-else>
          <b>{{ worth }} check{{ worth === 1 ? ' needs' : 's need' }} attention.</b>
          {{ worth === 1 ? 'It' : 'They' }} opened {{ wasted }} incident{{ wasted === 1 ? '' : 's' }} that fixed themselves with no customer impact.
          Each one is a page someone answered for nothing, and it teaches people to ignore pages.
        </template>
      </section>

      <section class="panel">
        <div v-if="!data.checks.length" class="empty">No alert-driven incidents in this window.</div>
        <div v-for="c in data.checks" :key="c.fingerprint" class="check-row">
          <div class="spread">
            <div class="row">
              <span class="badge" :class="`v-${c.verdict}`">{{ label[c.verdict] }}</span>
              <code>{{ c.fingerprint }}</code>
              <span class="faint">via {{ c.source }}</span>
            </div>
            <div class="nums">
              <span><b>{{ c.incidents }}</b> incidents</span>
              <span><b>{{ c.alerts }}</b> alerts</span>
              <span><b>{{ c.flaps }}</b> flaps</span>
              <span><b>{{ c.selfResolved }}</b> self-resolved</span>
              <span><b>{{ c.medianMinutesToMitigate ?? '–' }}</b> min to mitigate</span>
            </div>
          </div>
          <p class="advice">{{ c.advice }}</p>
        </div>
      </section>
    </template>
  </main>
</template>

<style scoped>
.callout { padding: 14px 16px; border-left: 4px solid var(--warn); }
.callout.ok { border-left-color: var(--ok); }
.check-row { padding: 14px 16px; border-top: 1px solid var(--line); }
.check-row:first-child { border-top: 0; }
.nums { display: flex; gap: 16px; flex-wrap: wrap; color: var(--muted); font-size: 13px; }
.nums b { color: var(--ink); }
.advice { margin: 6px 0 0; color: var(--muted); }
.v-healthy { background: var(--ok-bg); color: var(--ok); }
.v-noisy { background: var(--warn-bg); color: var(--warn); }
.v-flapping { background: var(--crit-bg); color: var(--crit); }
</style>
