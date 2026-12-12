import { isOxariumError, oxarium } from '@oxarium/sdk';
import { Hono } from 'hono';
import { cors } from 'hono/cors';

// The front end is another origin (the `web` service). It must share this API's site, e.g.
// app.example.com and api.example.com: the session cookie is SameSite=Lax.
const web = process.env.WEB_ORIGIN ?? 'http://localhost:5173';
// Sign-in returns to the front end, and it may post the sign-out form.
const ox = oxarium({ webOrigins: [web] });

export const app = new Hono();
app.use('*', cors({ origin: web, credentials: true }));
app.get('/healthz', (c) => c.json({ status: 'ok' }));

app.get('/auth/login', ox.auth.login());
app.get('/auth/callback', ox.auth.callback());
app.post('/auth/logout', ox.auth.logout());
// /billing/checkout?product=pro_monthly: creates the payment and sends the user to pay.
app.get('/billing/checkout', ox.billing.checkout());

// Who is signed in, what they paid for and how many credits they have.
app.get('/me', async (c) => {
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
app.post('/report', async (c) => {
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
