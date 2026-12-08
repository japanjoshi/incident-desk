<script setup lang="ts">
import { computed, ref } from 'vue'
import { api } from '../api.ts'
import { usePoll } from '../usePoll.ts'

const { data, error, refresh } = usePoll(() => api.onCall(28), 60_000)

// datetime-local wants local time without a zone
const local = (t: number) => {
  const d = new Date(t - new Date(t).getTimezoneOffset() * 60_000)
  return d.toISOString().slice(0, 16)
}
const form = ref({ responderId: '', start: local(Date.now()), end: local(Date.now() + 4 * 3_600_000), reason: '' })
const formError = ref<string | null>(null)
const name = (id: string) => data.value?.responders.find((r) => r.id === id)?.name ?? id

async function addOverride() {
  formError.value = null
  try {
    await api.addOverride({
      responderId: form.value.responderId,
      start: new Date(form.value.start).getTime(),
      end: new Date(form.value.end).getTime(),
      reason: form.value.reason || undefined,
    })
    form.value.reason = ''
    await refresh()
  } catch (e) {
    formError.value = (e as Error).message
  }
}
async function removeOverride(id: number) {
  await api.removeOverride(id)
  await refresh()
}

const fmt = (t: number) =>
  new Date(t).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

const levels = computed(() =>
  (data.value?.rotation.escalation ?? []).map((l, i) => {
    const t = l.target
    const who =
      t.type === 'primary'
        ? `Primary on call (${data.value!.current.primary.name})`
        : t.type === 'secondary'
          ? `Secondary on call (${data.value!.current.secondary.name})`
          : (data.value!.responders.find((r) => r.id === t.responderId)?.name ?? t.responderId)
    return { n: i + 1, who, when: l.afterMinutes === 0 ? 'Immediately' : `After ${l.afterMinutes} min without an ack` }
  }),
)
</script>

<template>
  <main class="wrap stack">
    <div>
      <h1>On-call</h1>
      <p class="muted" style="margin: 2px 0 0">Who gets woken up, and who gets woken up next if they don't answer.</p>
    </div>
    <p v-if="error" class="error">{{ error }}</p>

    <template v-if="data">
      <section class="panel now">
        <div>
          <div class="label">On call now · {{ data.rotation.name }}</div>
          <div class="who">{{ data.current.primary.name }}</div>
          <div class="faint">{{ data.current.primary.email }} · until {{ fmt(data.current.override?.until ?? data.current.end) }}</div>
          <div v-if="data.current.override" class="cover">
            Covering for {{ data.current.override.coveringFor.name }}<template v-if="data.current.override.reason"> · {{ data.current.override.reason }}</template>
          </div>
        </div>
        <div>
          <div class="label">Secondary</div>
          <div class="who small">{{ data.current.secondary.name }}</div>
          <div class="faint">{{ data.current.secondary.email }}</div>
        </div>
      </section>

      <div class="grid cols">
        <section class="panel">
          <div class="panel-head"><h2>Escalation policy</h2></div>
          <ol class="levels">
            <li v-for="l in levels" :key="l.n">
              <span class="n">{{ l.n }}</span>
              <div><div style="font-weight: 600">{{ l.who }}</div><div class="faint">{{ l.when }}</div></div>
            </li>
          </ol>
          <p class="faint panel-body" style="margin: 0; padding-top: 0">Paging stops as soon as anyone acknowledges.</p>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>Overrides</h2><span class="faint">cover part of someone's shift</span></div>
          <div v-if="!data.overrides.length" class="empty" style="padding: 16px">No overrides scheduled.</div>
          <div v-for="o in data.overrides" :key="o.id" class="ov">
            <div>
              <b>{{ name(o.responderId) }}</b>
              <span class="faint"> · {{ fmt(o.start) }} → {{ fmt(o.end) }}</span>
              <div v-if="o.reason" class="faint">{{ o.reason }}</div>
            </div>
            <button class="btn small" @click="removeOverride(o.id)">Remove</button>
          </div>
          <form class="panel-body ov-form" @submit.prevent="addOverride">
            <div>
              <label for="ow">Who covers</label>
              <select id="ow" v-model="form.responderId" required>
                <option value="" disabled>Choose…</option>
                <option v-for="r in data.responders" :key="r.id" :value="r.id">{{ r.name }}</option>
              </select>
            </div>
            <div><label for="of">From</label><input id="of" v-model="form.start" type="datetime-local" required /></div>
            <div><label for="ou">Until</label><input id="ou" v-model="form.end" type="datetime-local" required /></div>
            <div class="wide"><label for="or">Reason (optional)</label><input id="or" v-model="form.reason" placeholder="Doctor's appointment" /></div>
            <p v-if="formError" class="error wide">{{ formError }}</p>
            <div class="wide" style="text-align: right"><button class="btn primary">Add override</button></div>
          </form>
        </section>

        <section class="panel span">
          <div class="panel-head"><h2>Upcoming shifts</h2><span class="faint">{{ data.rotation.shiftHours }}h shifts</span></div>
          <table>
            <thead><tr><th>Starts</th><th>Primary</th><th>Secondary</th></tr></thead>
            <tbody>
              <tr v-for="(s, i) in data.shifts" :key="s.start" :class="{ cur: i === 0 }">
                <td>{{ i === 0 ? 'Now' : fmt(s.start) }}</td>
                <td>
                  {{ i === 0 ? data.current.primary.name : s.primary.name }}
                  <span v-if="i === 0 && data.current.override" class="faint">(covering for {{ s.primary.name }})</span>
                </td>
                <td class="muted">{{ i === 0 ? data.current.secondary.name : s.secondary.name }}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>
    </template>
  </main>
</template>

<style scoped>
.now { display: flex; gap: 48px; padding: 18px 20px; flex-wrap: wrap; }
.label { font-size: 12px; font-weight: 650; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
.who { font-size: 24px; font-weight: 750; margin: 2px 0; }
.who.small { font-size: 18px; }
.cols { grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr); align-items: start; }
.span { grid-column: 1 / -1; }
.cover { margin-top: 6px; display: inline-block; padding: 2px 8px; border-radius: 6px; background: var(--warn-bg); color: var(--warn); font-weight: 600; font-size: 13px; }
.ov { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); }
.ov-form { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.ov-form .wide { grid-column: 1 / -1; }
.levels { list-style: none; margin: 0; padding: 12px 16px; }
.levels li { display: flex; gap: 12px; padding: 8px 0; }
.n { width: 24px; height: 24px; border-radius: 50%; background: var(--bg); border: 1px solid var(--line); display: grid; place-items: center; font-size: 12px; font-weight: 700; flex: none; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 9px 16px; border-top: 1px solid var(--line); }
th { font-size: 12px; color: var(--muted); font-weight: 600; border-top: 0; }
tr.cur td { font-weight: 650; background: var(--bg); }
@media (max-width: 760px) {
  .cols, .ov-form { grid-template-columns: minmax(0, 1fr); }
}
</style>
