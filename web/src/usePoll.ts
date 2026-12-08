import { onMounted, onUnmounted, ref } from 'vue'

/** Load now, then refresh every `ms` while the tab is visible. Incidents change fast. */
export function usePoll<T>(load: () => Promise<T>, ms = 5000) {
  const data = ref<T | null>(null)
  const error = ref<string | null>(null)
  let timer: ReturnType<typeof setInterval> | undefined

  async function refresh() {
    try {
      data.value = (await load()) as never
      error.value = null
    } catch (e) {
      error.value = (e as Error).message
    }
  }
  onMounted(() => {
    void refresh()
    timer = setInterval(() => document.visibilityState === 'visible' && void refresh(), ms)
  })
  onUnmounted(() => clearInterval(timer))
  return { data, error, refresh }
}
