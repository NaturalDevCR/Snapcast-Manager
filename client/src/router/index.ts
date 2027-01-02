import { createRouter, createWebHistory } from 'vue-router'
import Login from '../views/Login.vue'
import Setup from '../views/Setup.vue'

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
      component: () => import('../views/Dashboard.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/server',
      name: 'server-config',
      component: () => import('../views/ServerConfig.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/security',
      name: 'security',
      component: () => import('../views/Security.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/watchdogs',
      name: 'watchdogs',
      component: () => import('../views/Watchdogs.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/logs',
      name: 'logs',
      component: () => import('../views/Logs.vue'),
      meta: { requiresAuth: true }
    },
    {
      // Task 63: self-diagnostics UI (Stage 5, item 5.5, part 2/2), consuming
      // GET /api/diagnostics (Task 62). Authenticated server-mode page, same
      // guard shape as /watchdogs/-tools -- no special guard beyond that.
      path: '/diagnostics',
      name: 'diagnostics',
      component: () => import('../views/Diagnostics.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/routing',
      name: 'routing',
      component: () => import('../views/Routing.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/client',
      name: 'client-dashboard',
      component: () => import('../views/ClientDashboard.vue'),
      meta: { requiresAuth: true }
    },
    {
      // ALSA mixer (docs/superpowers/specs/2026-12-03-alsa-mixer-design.md).
      // Under /client so client-only installs keep it (utils/clientMode.ts).
      path: '/client/mixer',
      name: 'alsa-mixer',
      component: () => import('../views/AlsaMixer.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/client/calibration',
      name: 'room-calibration',
      component: () => import('../views/RoomCalibration.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/client/calibration/link',
      name: 'calibration-link',
      component: () => import('../views/CalibrationLink.vue'),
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
      component: () => import('../views/Tools.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/pipe-sources',
      name: 'pipe-sources',
      component: () => import('../views/PipeSources.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/radio-streams',
      redirect: '/pipe-sources',
    },
    {
      path: '/onboarding',
      name: 'onboarding',
      component: () => import('../views/Onboarding.vue'),
      meta: { requiresAuth: true }
    },
    {
      // Dev-only visual showcase for client/src/components/ui/* primitives
      // (Task 21). Deliberately unauthenticated and NOT linked from
      // Layout.vue's navigation — reachable only by visiting this URL
      // directly. See client/src/views/dev/UiKit.vue for details.
      path: '/dev/ui-kit',
      name: 'dev-ui-kit',
      component: () => import('../views/dev/UiKit.vue'),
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

// After an update the open tab still asks for the old version's files. Loading
// the page again gets the new ones; once per path, in case that is not it.
router.onError((error, to) => {
  if (!/dynamically imported module|Importing a module script failed|preload CSS/i.test(String(error?.message))) return;
  const key = 'reloaded-for';
  if (sessionStorage.getItem(key) === to.fullPath) return;
  sessionStorage.setItem(key, to.fullPath);
  window.location.assign(to.fullPath);
});
router.afterEach((_to, _from, failure) => {
  if (!failure) sessionStorage.removeItem('reloaded-for');
});

export default router
