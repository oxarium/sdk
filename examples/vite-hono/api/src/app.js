import { isOxariumError, oxarium } from '@oxarium/sdk';
import { Hono } from 'hono';

// The platform routes `/api/*` of the app's hostname to this service and leaves the path as it
// is, so the browser sees one origin: no CORS, and the session cookie needs no shared site.
const base = '/api';
const ox = oxarium({
  routes: {
    login: `${base}/auth/login`,
    callback: `${base}/auth/callback`,
    logout: `${base}/auth/logout`,
    checkout: `${base}/billing/checkout`,
  },
});

export const app = new Hono();
// The platform's health check calls the service itself, not through `/api`.
app.get('/healthz', (c) => c.json({ status: 'ok' }));
const api = app.basePath(base);

api.get('/auth/login', ox.auth.login());
api.get('/auth/callback', ox.auth.callback());
api.post('/auth/logout', ox.auth.logout());
// /api/billing/checkout?product=pro_monthly: creates the payment and sends the user to pay.
api.get('/billing/checkout', ox.billing.checkout());

// Who is signed in, what they paid for and how many credits they have.
api.get('/me', async (c) => {
  const user = await ox.auth.getUser(c);
  if (!user) return c.json({ user: null });
  const [pro, balances] = await Promise.all([ox.billing.hasAccess(user, 'pro'), user.balances]);
  return c.json({
    user: { email: user.email, name: user.name },
    pro,
    credits: balances.ai_credits ?? 0,
  });
});

// The paid feature: needs the `pro` entitlement and costs one credit.
api.post('/report', async (c) => {
  const user = await ox.auth.requireUser(c);
  if (!(await ox.billing.hasAccess(user, 'pro'))) return c.json({ code: 'upgrade_required' }, 402);
  // The browser sends one id per click, so a retry of the same click is charged once.
  const { id } = await c.req.json().catch(() => ({}));
  if (typeof id !== 'string') return c.json({ code: 'bad_request' }, 400);
  const entry = await ox.ledger.debit('ai_credits', user, 1, {
    reason: 'report',
    idempotencyKey: `report-${id}`,
  });
  await ox.analytics.track('report_created', { user });
  return c.json({ report: `Report for ${user.email}`, credits: entry.balance_after });
});

app.onError((error, c) => {
  // Signed out: the SDK's own answer (401 for API calls).
  if (isOxariumError(error) && error.response) return error.response;
  if (isOxariumError(error, 'insufficient_balance')) return c.json({ code: 'no_credits' }, 402);
  if (isOxariumError(error, 'validation_failed')) return c.json({ code: 'bad_request' }, 400);
  console.error(error);
  return c.json({ code: 'internal' }, 500);
});
