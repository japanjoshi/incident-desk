import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import App from './App.vue'
import './styles.css'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: () => import('./views/Incidents.vue') },
    { path: '/incidents/:id', component: () => import('./views/IncidentDetail.vue'), props: (r) => ({ id: Number(r.params.id) }) },
    { path: '/on-call', component: () => import('./views/OnCall.vue') },
    { path: '/signals', component: () => import('./views/Signals.vue') },
    { path: '/status', component: () => import('./views/StatusPage.vue'), meta: { public: true } },
  ],
})

createApp(App).use(router).mount('#app')
