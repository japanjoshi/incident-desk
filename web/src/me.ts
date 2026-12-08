import { ref, watch } from 'vue'

// Who is acting in this browser. Stored per viewer; falls back gracefully if storage is blocked.
let initial = 'Tomasz Nowak'
try {
  initial = localStorage.getItem('incident-desk:me') ?? initial
} catch {}
export const me = ref(initial)
watch(me, (v) => {
  try {
    localStorage.setItem('incident-desk:me', v)
  } catch {}
})
