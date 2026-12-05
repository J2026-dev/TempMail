import { createRouter, createWebHistory } from 'vue-router';
import LandingView from './views/LandingView.vue';
import AuthView from './views/AuthView.vue';
import MailView from './views/MailView.vue';
import SettingsView from './views/SettingsView.vue';
import AdminView from './views/AdminView.vue';
import SetupView from './views/SetupView.vue';
import SiteGateView from './views/SiteGateView.vue';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: LandingView, meta: { standalone: true } },
    { path: '/login', component: AuthView, meta: { standalone: true } },
    { path: '/setup', component: SetupView, meta: { standalone: true } },
    { path: '/unlock', component: SiteGateView, meta: { standalone: true } },
    { path: '/mail/:mailboxId?', component: MailView },
    { path: '/settings/:tab?', component: SettingsView },
    { path: '/admin/:tab?', component: AdminView },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ],
  scrollBehavior: () => ({ top: 0 })
});

export default router;
