import { createRouter, createWebHistory } from 'vue-router'
import Dashboard from '../views/Dashboard.vue'
import ClientDashboard from '../views/ClientDashboard.vue'
import AlsaMixer from '../views/AlsaMixer.vue'
import Login from '../views/Login.vue'
import ServerConfig from '../views/ServerConfig.vue'
import Security from '../views/Security.vue'
import Setup from '../views/Setup.vue'
import Logs from '../views/Logs.vue'
import Watchdogs from '../views/Watchdogs.vue'
import Diagnostics from '../views/Diagnostics.vue'
import Routing from '../views/Routing.vue'
import Tools from '../views/Tools.vue'
import PipeSources from '../views/PipeSources.vue'
import Onboarding from '../views/Onboarding.vue'
import UiKit from '../views/dev/UiKit.vue'

import { fetchApi } from '../utils/api'
import { useSystemStore } from '../stores/system'
import { clientModeRedirect } from '../utils/clientMode'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/setup',
      name: 'setup',
      component: Setup
    },
    {
      path: '/login',
      name: 'login',
      component: Login
    },
    {
      path: '/',
      name: 'dashboard',
      component: Dashboard,
      meta: { requiresAuth: true }
    },
    {
      path: '/server',
      name: 'server-config',
      component: ServerConfig,
      meta: { requiresAuth: true }
    },
    {
      path: '/security',
      name: 'security',
      component: Security,
      meta: { requiresAuth: true }
    },
    {
      path: '/watchdogs',
      name: 'watchdogs',
      component: Watchdogs,
      meta: { requiresAuth: true }
    },
    {
      path: '/logs',
      name: 'logs',
      component: Logs,
      meta: { requiresAuth: true }
    },
    {
      // Task 63: self-diagnostics UI (Stage 5, item 5.5, part 2/2), consuming
      // GET /api/diagnostics (Task 62). Authenticated server-mode page, same
      // guard shape as /watchdogs/-tools -- no special guard beyond that.
      path: '/diagnostics',
      name: 'diagnostics',
      component: Diagnostics,
      meta: { requiresAuth: true }
    },
    {
      path: '/routing',
      name: 'routing',
      component: Routing,
      meta: { requiresAuth: true }
    },
    {
      path: '/client',
      name: 'client-dashboard',
      component: ClientDashboard,
      meta: { requiresAuth: true }
    },
    {
      // ALSA mixer (docs/superpowers/specs/2026-12-03-alsa-mixer-design.md).
      // Under /client so client-only installs keep it (utils/clientMode.ts).
      path: '/client/mixer',
      name: 'alsa-mixer',
      component: AlsaMixer,
      meta: { requiresAuth: true }
    },
    {
      path: '/client/:id/dsp',
      name: 'dsp-editor',
      component: () => import('../views/DspEditor.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/tools',
      name: 'tools',
      component: Tools,
      meta: { requiresAuth: true }
    },
    {
      path: '/pipe-sources',
      name: 'pipe-sources',
      component: PipeSources,
      meta: { requiresAuth: true }
    },
    {
      path: '/radio-streams',
      redirect: '/pipe-sources',
    },
    {
      path: '/onboarding',
      name: 'onboarding',
      component: Onboarding,
      meta: { requiresAuth: true }
    },
    {
      // Dev-only visual showcase for client/src/components/ui/* primitives
      // (Task 21). Deliberately unauthenticated and NOT linked from
      // Layout.vue's navigation — reachable only by visiting this URL
      // directly. See client/src/views/dev/UiKit.vue for details.
      path: '/dev/ui-kit',
      name: 'dev-ui-kit',
      component: UiKit,
    },

  ]
})

// Once the system reports initialized it stays that way — cache the answer so
// we don't hit /auth/setup-status on every single navigation.
let setupInitialized = false;

router.beforeEach(async (to, _from, next) => {
  const token = localStorage.getItem('token');

  // Skip setup check for the setup route itself to avoid infinite loops
  if (to.path !== '/setup' && !setupInitialized) {
    try {
      const { isInitialized } = await fetchApi('/auth/setup-status');
      if (!isInitialized) {
        if (token) {
           localStorage.removeItem('token');
        }
        return next('/setup');
      }
      setupInitialized = true;
    } catch (err) {
      console.error('Failed to check setup status:', err);
    }
  }

  // RE-read token in case we just deleted it above
  const currentToken = localStorage.getItem('token');

  if (to.meta.requiresAuth && !currentToken) {
    next('/login');
  } else if (to.meta.requiresAuth) {
    // Resolve the install mode BEFORE the page renders, so a client-only
    // install never paints a server page (and its menus) first. See
    // utils/clientMode.ts.
    const systemStore = useSystemStore();
    await systemStore.ensureMode();
    const redirect = clientModeRedirect(systemStore.snapcastMode, to.path, to.query);
    if (redirect) next(redirect);
    else next();
  } else if (to.path === '/setup' && currentToken) {
    // If already logged in, no need for setup
    next('/');
  } else {
    next();
  }
});

export default router
