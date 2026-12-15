import { createRouter, createWebHistory } from 'vue-router';

// Keep admin tools and the mail reader out of unrelated pages' first download.
const LandingView = () => import('./views/LandingView.vue');
const AuthView = () => import('./views/AuthView.vue');
const MailView = () => import('./views/MailView.vue');
const SettingsView = () => import('./views/SettingsView.vue');
const AdminView = () => import('./views/AdminView.vue');
const SetupView = () => import('./views/SetupView.vue');
const SiteGateView = () => import('./views/SiteGateView.vue');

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
