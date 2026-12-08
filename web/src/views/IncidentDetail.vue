<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { api, type Component, type IncidentStatus, type SituationBrief, type TimelineKind } from '../api.ts'
import { ago, clock, duration, impactLabel, severityLabel, statusLabel, STATUSES } from '../format.ts'
import { me } from '../me.ts'
import { usePoll } from '../usePoll.ts'

const props = defineProps<{ id: number }>()
const { data: inc, error, refresh } = usePoll(() => api.incident(props.id), 4000)
const { data: note, refresh: refreshNote } = usePoll(() => api.triage(props.id), 4000)
const { data: brief, refresh: refreshBriefData } = usePoll(() => api.brief(props.id), 4000)
const briefing = ref(false)
const freshBrief = ref<SituationBrief | null>(null) // a fallback reason only comes back from the POST
const shownBrief = computed(() => (freshBrief.value?.basedOnEvents === brief.value?.basedOnEvents ? freshBrief.value : brief.value))
const triaging = ref(false)
const messageBox = ref<HTMLTextAreaElement>()
const postmortem = ref('')
const pmCopied = ref(false)
const components = ref<Component[]>([])
api.summary().then((s) => (components.value = s.components))
const name = (id: string) => components.value.find((c) => c.id === id)?.name ?? id

const draft = ref({ status: '' as IncidentStatus | '', message: '', public: true })
const busy = ref(false)
const actionError = ref<string | null>(null)
const showContext = ref(false)
const context = ref('')
const copied = ref(false)

watch(
  () => inc.value?.status,
  (s) => {
    if (s && !draft.value.status) draft.value.status = s
  },
)

const open = computed(() => inc.value && inc.value.status !== 'resolved')
const timeline = computed(() => [...(inc.value?.timeline ?? [])].reverse())

async function run(fn: () => Promise<unknown>) {
  busy.value = true
  actionError.value = null
  try {
    await fn()
    await refresh()
  } catch (e) {
    actionError.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

const ack = () => run(() => api.ack(props.id, me.value))
const post = () =>
  run(async () => {
    await api.update(props.id, {
      status: draft.value.status || undefined,
      message: draft.value.message,
      author: me.value,
      public: draft.value.public,
    })
    draft.value.message = ''
  })

async function refreshBrief() {
  briefing.value = true
  try {
    freshBrief.value = await api.refreshBrief(props.id)
    await refreshBriefData()
  } catch (e) {
    actionError.value = (e as Error).message
  } finally {
    briefing.value = false
  }
}

async function rerunTriage() {
  triaging.value = true
  try {
    await api.rerunTriage(props.id)
    await Promise.all([refreshNote(), refresh()])
  } catch (e) {
    actionError.value = (e as Error).message
  } finally {
    triaging.value = false
  }
}

function useDraft() {
  if (!note.value) return
  draft.value.message = note.value.suggestedPublicUpdate
  draft.value.public = true
  messageBox.value?.focus()
}

async function loadPostmortem() {
  postmortem.value = postmortem.value ? '' : await api.postmortem(props.id)
}
async function copyPostmortem() {
  await navigator.clipboard.writeText(postmortem.value)
  pmCopied.value = true
  setTimeout(() => (pmCopied.value = false), 1500)
}
function downloadPostmortem() {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([postmortem.value], { type: 'text/markdown' }))
  a.download = `postmortem-incident-${props.id}.md`
  a.click()
  URL.revokeObjectURL(a.href)
}

async function toggleContext() {
  showContext.value = !showContext.value
  if (showContext.value) context.value = await api.context(props.id)
}
async function copyContext() {
  await navigator.clipboard.writeText(context.value)
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}

const icon: Record<TimelineKind, string> = {
  created: '●', alert: '⚡', recovered: '↺', page: '☎', ack: '✓', update: '✎', resolved: '✔', triage: '✦',
}
</script>

<template>
  <main class="wrap stack">
    <RouterLink to="/" class="faint">← All incidents</RouterLink>
    <p v-if="error" class="error">{{ error }}</p>

    <template v-if="inc">
      <header class="stack" style="--gap: 8px">
        <div class="row">
          <span class="badge" :class="inc.severity">{{ severityLabel[inc.severity] }}</span>
          <span class="badge" :class="`st-${inc.status}`">{{ statusLabel[inc.status] }}</span>
          <span class="faint">#{{ inc.id }} · {{ inc.source }}<template v-if="inc.fingerprint"> · <code>{{ inc.fingerprint }}</code></template></span>
        </div>
        <h1>{{ inc.title }}</h1>
        <div class="facts">
          <div><span>Opened</span>{{ clock(inc.createdAt) }} <span class="faint">({{ ago(inc.createdAt) }})</span></div>
          <div>
            <span>Acknowledged</span>
            <template v-if="inc.acknowledgedAt">{{ inc.acknowledgedBy }} after {{ duration(inc.acknowledgedAt - inc.createdAt) }}</template>
            <b v-else class="t-major_outage pulse">Not yet · paged {{ inc.escalationLevel }} level{{ inc.escalationLevel === 1 ? '' : 's' }}</b>
          </div>
          <div><span>Mitigated</span>{{ inc.mitigatedAt ? `after ${duration(inc.mitigatedAt - inc.createdAt)}` : '–' }}</div>
          <div><span>Alerts</span>{{ inc.alertCount }}</div>
        </div>
      </header>

      <div class="layout">
        <div class="stack">
          <section v-if="open" class="panel">
            <form class="panel-body stack" @submit.prevent="post">
              <div class="spread">
                <h2>Post an update</h2>
                <button v-if="!inc.acknowledgedAt" type="button" class="btn danger" :disabled="busy" @click="ack">Acknowledge as {{ me }}</button>
              </div>
              <div class="steps" role="radiogroup" aria-label="Status">
                <button
                  v-for="s in STATUSES"
                  :key="s"
                  type="button"
                  class="step"
                  :class="{ on: draft.status === s }"
                  :aria-checked="draft.status === s"
                  role="radio"
                  @click="draft.status = s"
                >{{ statusLabel[s] }}</button>
              </div>
              <textarea ref="messageBox" v-model="draft.message" required placeholder="What do we know? What are we doing? When is the next update?"></textarea>
              <div class="spread">
                <label class="check"><input v-model="draft.public" type="checkbox" /> Publish to status page</label>
                <button class="btn primary" :disabled="busy || !draft.message.trim()">
                  {{ draft.status === 'resolved' ? 'Resolve incident' : 'Post update' }}
                </button>
              </div>
              <p v-if="actionError" class="error">{{ actionError }}</p>
            </form>
          </section>

          <section class="panel">
            <div class="panel-head"><h2>Timeline</h2><span class="faint">newest first</span></div>
            <ol class="tl">
              <li v-for="e in timeline" :key="e.id" :class="`k-${e.kind}`">
                <span class="ic" aria-hidden="true">{{ icon[e.kind] }}</span>
                <div>
                  <div class="msg">{{ e.message }}</div>
                  <div class="faint meta">
                    {{ e.author }} · {{ clock(e.at) }}
                    <span v-if="e.public" class="pub">public</span>
                  </div>
                </div>
              </li>
            </ol>
          </section>
        </div>

        <aside class="stack">
          <section v-if="shownBrief" class="panel brief">
            <div class="panel-head">
              <h2>✦ Where we are</h2>
              <button class="btn small" :disabled="briefing" @click="refreshBrief">{{ briefing ? 'Thinking…' : 'Refresh' }}</button>
            </div>
            <div class="panel-body tri">
              <p class="faint engine">
                {{ shownBrief.engine === 'claude' ? 'Claude' : 'Built-in' }} · updates as the timeline changes · internal only
              </p>
              <p v-if="shownBrief.fallbackReason" class="error">{{ shownBrief.fallbackReason }}</p>
              <p v-if="shownBrief.aiOutdated" class="faint">New events since Claude's last brief. Refresh to update it.</p>
              <p class="headline">{{ shownBrief.headline }}</p>
              <div><h3>What we know</h3><ul><li v-for="(k, i) in shownBrief.known" :key="i">{{ k }}</li></ul></div>
              <div><h3>{{ open ? "What we're doing" : 'Who worked on it' }}</h3><ul><li v-for="(d, i) in shownBrief.doing" :key="i">{{ d }}</li></ul></div>
              <div v-if="shownBrief.suggestions.length">
                <h3>Suggested next</h3>
                <ul class="sugg">
                  <li v-for="(s, i) in shownBrief.suggestions" :key="i" :class="{ urgent: s.urgent }">
                    <span v-if="s.urgent" class="now">Now</span>{{ s.text }}
                  </li>
                </ul>
              </div>
              <div v-if="shownBrief.openQuestions.length">
                <h3>Open questions</h3>
                <ul><li v-for="(q, i) in shownBrief.openQuestions" :key="i">{{ q }}</li></ul>
              </div>
            </div>
          </section>

          <section v-if="note || open" class="panel triage">
            <div class="panel-head">
              <h2>✦ Triage agent</h2>
              <button v-if="open" class="btn small" :disabled="triaging" @click="rerunTriage">{{ triaging ? 'Thinking…' : 'Re-run' }}</button>
            </div>
            <div v-if="!note" class="panel-body faint">No triage note yet.</div>
            <div v-else class="panel-body stack tri">
              <p class="faint engine">
                {{ note.engine === 'claude' ? 'Claude' : 'Built-in analysis' }} · {{ ago(note.at) }} · internal only
              </p>
              <p v-if="note.fallbackReason" class="error">{{ note.fallbackReason }}</p>
              <p>{{ note.summary }}</p>
              <div v-if="note.likelyCause"><h3>Likely cause</h3><p>{{ note.likelyCause }}</p></div>
              <div v-if="note.nextSteps.length">
                <h3>Next steps</h3>
                <ol><li v-for="(s, i) in note.nextSteps" :key="i">{{ s }}</li></ol>
              </div>
              <div v-if="note.similar.length">
                <h3>Similar incidents</h3>
                <RouterLink v-for="s in note.similar" :key="s.id" :to="`/incidents/${s.id}`" class="sim">
                  #{{ s.id }} {{ s.title }} <span class="faint">· {{ s.daysAgo }}d ago</span>
                </RouterLink>
              </div>
              <div v-if="open">
                <h3>Draft customer update</h3>
                <blockquote>{{ note.suggestedPublicUpdate }}</blockquote>
                <button class="btn small" @click="useDraft">Use as draft</button>
              </div>
            </div>
          </section>

          <section v-if="inc.status === 'resolved'" class="panel">
            <div class="panel-head">
              <h2>Postmortem</h2>
              <button class="btn small" @click="loadPostmortem">{{ postmortem ? 'Hide' : 'Draft it' }}</button>
            </div>
            <div class="panel-body">
              <p class="faint" style="margin: 0 0 8px">A blameless draft built from the timeline: metrics, what went well, what didn't, and gaps for people to fill.</p>
              <template v-if="postmortem">
                <pre class="ctx">{{ postmortem }}</pre>
                <div class="row">
                  <button class="btn small" @click="copyPostmortem">{{ pmCopied ? 'Copied' : 'Copy' }}</button>
                  <button class="btn small" @click="downloadPostmortem">Download .md</button>
                </div>
              </template>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head"><h2>Affected</h2></div>
            <div class="panel-body">
              <p v-if="!inc.affected.length" class="faint" style="margin: 0">No components linked.</p>
              <div v-for="a in inc.affected" :key="a.componentId" class="spread aff">
                <span>{{ name(a.componentId) }}</span>
                <span class="row" :class="`t-${a.impact}`"><span class="dot" :class="`i-${a.impact}`"></span>{{ impactLabel[a.impact] }}</span>
              </div>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>Agent context</h2>
              <button class="btn small" @click="toggleContext">{{ showContext ? 'Hide' : 'Show' }}</button>
            </div>
            <div class="panel-body">
              <p class="faint" style="margin: 0 0 8px">
                One plain-text briefing for an AI agent or a responder joining late. Same as
                <code>ir context {{ inc.id }}</code>.
              </p>
              <template v-if="showContext">
                <pre class="ctx">{{ context }}</pre>
                <button class="btn small" @click="copyContext">{{ copied ? 'Copied' : 'Copy' }}</button>
              </template>
            </div>
          </section>
        </aside>
      </div>
    </template>
  </main>
</template>

<style scoped>
.facts { display: flex; flex-wrap: wrap; gap: 8px 28px; }
.facts span:first-child { display: block; font-size: 12px; font-weight: 600; color: var(--muted); }
.layout { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 16px; align-items: start; }
.steps { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.step { font: inherit; font-weight: 600; font-size: 13px; height: 32px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel); color: var(--muted); cursor: pointer; }
.step.on { background: var(--ink); border-color: var(--ink); color: var(--panel); }
.tl { list-style: none; margin: 0; padding: 8px 16px 12px; }
.tl li { display: grid; grid-template-columns: 26px 1fr; gap: 8px; padding: 10px 0; border-top: 1px solid var(--line); }
.tl li:first-child { border-top: 0; }
.ic { width: 24px; height: 24px; border-radius: 50%; display: grid; place-items: center; font-size: 12px; background: var(--bg); color: var(--muted); }
.k-page .ic, .k-alert .ic { background: var(--crit-bg); color: var(--crit); }
.k-ack .ic, .k-resolved .ic, .k-recovered .ic { background: var(--ok-bg); color: var(--ok); }
.k-triage .ic { background: color-mix(in srgb, var(--accent) 15%, transparent); color: var(--accent); }
.triage { border-color: color-mix(in srgb, var(--accent) 40%, var(--line)); }
.tri { --gap: 10px; }
.tri p { margin: 0; }
.tri > * + * { margin-top: 12px; }
.tri h3 { font-size: 12px; font-weight: 650; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; margin: 0 0 4px; }
.tri ol, .tri ul { margin: 0; padding-left: 18px; }
.brief { border-color: color-mix(in srgb, var(--accent) 40%, var(--line)); }
.headline { font-weight: 650; }
.sugg li.urgent { color: var(--crit); font-weight: 600; }
.now { display: inline-block; margin-right: 6px; padding: 0 5px; border-radius: 4px; background: var(--crit-bg); color: var(--crit); font-size: 11px; font-weight: 700; text-transform: uppercase; }
.tri li + li { margin-top: 4px; }
.engine { font-size: 12px; }
.sim { display: block; padding: 3px 0; color: var(--accent); }
blockquote { margin: 0 0 8px; padding: 8px 10px; border-left: 3px solid var(--accent); background: var(--bg); border-radius: 0 6px 6px 0; }
.msg { white-space: pre-wrap; }
.meta { font-size: 12.5px; }
.pub { margin-left: 6px; padding: 1px 6px; border-radius: 4px; background: var(--ok-bg); color: var(--ok); font-weight: 600; font-size: 11px; }
.aff + .aff { margin-top: 8px; }
.ctx { max-height: 320px; overflow: auto; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 10px; font-size: 11.5px; white-space: pre-wrap; margin: 0 0 8px; }
@media (max-width: 860px) {
  .layout { grid-template-columns: 1fr; }
  .steps { grid-template-columns: 1fr 1fr; }
}
</style>
