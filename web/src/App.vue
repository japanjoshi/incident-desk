<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { me } from './me.ts'

const route = useRoute()
const isPublic = computed(() => route.meta.public === true)
</script>

<template>
  <RouterView v-if="isPublic" />
  <template v-else>
    <header class="top">
      <div class="top-inner">
        <RouterLink to="/" class="brand"><span class="logo" aria-hidden="true"></span>Incident Desk</RouterLink>
        <nav>
          <RouterLink to="/" :class="{ on: route.path === '/' || route.path.startsWith('/incidents') }">Incidents</RouterLink>
          <RouterLink to="/on-call" active-class="on">On-call</RouterLink>
          <RouterLink to="/signals" active-class="on">Signals</RouterLink>
          <a href="/status" target="_blank" rel="noopener">Status page ↗</a>
        </nav>
        <label class="me">
          <span>Acting as</span>
          <input v-model.trim="me" aria-label="Your name" />
        </label>
      </div>
    </header>
    <RouterView />
  </template>
</template>

<style scoped>
.top { background: var(--panel); border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 5; }
.top-inner { max-width: 1080px; margin: 0 auto; padding: 0 16px; height: 56px; display: flex; align-items: center; gap: 24px; }
.brand { display: flex; align-items: center; gap: 8px; font-weight: 750; letter-spacing: -0.01em; }
.logo { width: 14px; height: 14px; border-radius: 50%; background: var(--crit); box-shadow: 0 0 0 4px var(--crit-bg); }
nav { display: flex; gap: 4px; flex: 1; }
nav a { padding: 6px 10px; border-radius: 7px; color: var(--muted); font-weight: 550; }
nav a:hover, nav a.on { color: var(--ink); background: var(--bg); }
.me { display: flex; align-items: center; gap: 8px; margin: 0; font-weight: 500; }
.me input { width: 150px; height: 30px; padding: 4px 8px; }
@media (max-width: 640px) {
  .top-inner { gap: 10px; }
  .brand { font-size: 0; gap: 0; }
  nav a { padding: 6px 8px; }
  .me span, nav a[target] { display: none; }
  .me input { width: 110px; }
}
</style>
