# @oxarium/sdk

[![ci](https://github.com/oxarium/sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/oxarium/sdk/actions/workflows/ci.yml)

Auth, billing, ledger, analytics, sandboxes and webhooks for apps that run on Oxarium.

- TypeScript, ESM, types included. No runtime dependencies: everything is Web Crypto and `fetch`.
- Runs on Node 20+, Bun, Deno and edge runtimes. Handlers take a Web `Request` and return a `Response`.
- The browser never holds a token or a key. The session is an encrypted, `HttpOnly` cookie.

**Status:** version 0.2. The API may still change before 1.0. The package is in this repository's
[releases](https://github.com/oxarium/sdk/releases), not on npm yet:

```sh
npm install https://github.com/oxarium/sdk/releases/download/v0.2.0/oxarium-sdk-0.2.0.tgz
```

An app from `oxa init` has it already.

Using Oxarium? Start at **[oxarium/oxarium](https://github.com/oxarium/oxarium)**: installation, documentation and issues.

An app deployed on Oxarium already has `OXARIUM_API_URL`, `OXARIUM_SIGN_IN_URL`, `OXARIUM_CLIENT_ID`
and `OXARIUM_SECRET_KEY`. Elsewhere, set them or pass
`{ apiUrl, signInUrl, clientId, secretKey }`. On edge runtimes pass the bindings: `oxarium({ env })`.
Your app uses version 0.1? See [From 0.1 to 0.2](#from-01-to-02).

Guides, one per task, in English and Bahasa Indonesia: [`docs/`](docs/README.md). Working apps
for the two templates the CLI ships: [`examples/nextjs`](examples/nextjs) and
[`examples/vite-hono`](examples/vite-hono).

## Auth

```ts
import { Hono } from 'hono';
import { isOxariumError, oxarium } from '@oxarium/sdk';

const ox = oxarium();
const app = new Hono();
app.get('/auth/login', ox.auth.login());        // to the sign-in host (PKCE S256, state, nonce)
app.get('/auth/callback', ox.auth.callback());  // exchanges the code, sets the session cookie
app.post('/auth/logout', ox.auth.logout());
app.get('/api/me', async (c) => {
	const user = await ox.auth.requireUser(c);  // signed out: throws; see below
	return c.json({ id: user.id, email: user.email, plan: user.attributes.plan });
});
app.onError((error) => (isOxariumError(error) && error.response) || new Response(null, { status: 500 }));
```

`requireUser` throws an `OxariumError` (`code: 'signed_out'`) whose `response` is a 401 for API
calls and a redirect to `/auth/login?return_to=…` for page loads. `getUser` returns `null` instead.
`{ fresh: true }` asks the server, so a ban or a sign-out elsewhere counts at once.

In the browser: `import { login, logout } from '@oxarium/sdk/client'`.

Next.js: `export const GET = ox.auth.login()` in `app/auth/login/route.ts` (same for callback and
logout), and `export const proxy = ox.auth.middleware({ protect: ['/dashboard'] })` in `proxy.js`
(`middleware.js` exporting `middleware` before Next.js 16). The proxy refreshes the session; server
components read it with `ox.auth.getUser(await headers())`, which never refreshes.
A static front end with a separate API service (the Vite + Hono template): serve the API under
`/api` of the same hostname and pass the paths as `routes` (see `examples/vite-hono`). App
hostnames on the platform do not share cookies, so two hostnames only work on your own domain,
with `oxarium({ webOrigins: ['https://app.example.com'] })`. The platform sets `OXARIUM_URL`;
behind your own proxy, set it to the public address.
With plain `Request`/`Response`, wrap your answer so a refreshed cookie reaches the browser:
`return ox.auth.respond(request, response)`.

## Billing

```ts
// Send the signed-in user to pay. The browser side: checkout('pro_monthly') from '@oxarium/sdk/client'.
app.get('/billing/checkout', ox.billing.checkout());

// Or create the checkout yourself:
const { url } = await ox.billing.createCheckout({
	product: 'pro_monthly',
	user,
	successUrl: 'https://app.example.com/thanks',
	cancelUrl: 'https://app.example.com/pricing'
});

if (!(await ox.billing.hasAccess(user, 'pro'))) return c.redirect(url);  // "yes" cached 30 s per user, "no" 3 s
const payment = await ox.billing.getPayment(paymentId);                 // payment.status === 'paid'
```

Amounts are whole numbers of the currency's minor unit, never floats.

## Ledger

```ts
// Idempotent: the same key is applied once, later calls answer `replayed: true`.
await ox.ledger.debit('ai_credits', user, 5, { reason: 'summary', idempotencyKey: jobId });
await ox.ledger.credit('ai_credits', user, 20, { reason: 'welcome', idempotencyKey: `welcome-${user.id}` });

const credits = (await user.balances).ai_credits;          // read once per request, on first use
const all = await ox.ledger.balances(user.id);             // { ai_credits: 15 }

try {
	await ox.ledger.debit('ai_credits', user, 500, { reason: 'export', idempotencyKey: exportId });
} catch (error) {
	if (isOxariumError(error, 'insufficient_balance')) return c.json({ balance: error.problem.balance }, 402);
	throw error;
}
```

## Analytics

Cookieless page views need one tag (the platform serves it on your own hostname):

```html
<script defer src="/_oxarium/a.js"></script>
```

```ts
import { track } from '@oxarium/sdk/client';
track('signup_clicked');                               // browser: a custom event, names only

await ox.analytics.track('report_exported', { user }); // server: never throws
```

Event names match `^[a-z][a-z0-9_]{0,39}$`. The tag sets no cookie, uses no storage, sends the
path without query or fragment, and sends nothing from automated browsers. Its source is
`src/snippet.ts`; the build writes it to `dist/a.js` (about 2 KB). With analytics v2 it also
sends engagement and Web Vitals, `track(name, props)` and `identify(accessToken)`
(`docs/en/analytics.md`).

## Sandboxes

Containers for code that nobody has read yet: what your users' agent wrote, for example. They have
none of the app's variables, reach nothing of the project, and are gone afterwards. An admin switches
them on for the project's own code.

```ts
const { exitCode, stdout, files } = await ox.sandboxes.run({
	files: { 'main.py': code, 'data.csv': csv },
	command: ['python', 'main.py'],
	collect: ['out/*']
});

const box = await ox.sandboxes.create({ timeoutS: 1800 });   // one that stays
await box.write('index.html', html);
await box.start(['python', '-m', 'http.server', '5173']);
const url = await box.url(5173);                             // opens in a browser, for whoever has it
```

An app without sign-in: `import { createSandboxes } from '@oxarium/sdk/sandboxes'`. The guide:
[`docs/en/sandboxes.md`](docs/en/sandboxes.md).

## Webhooks

```ts
app.post('/webhooks/oxarium', ox.webhooks.handler({
	'payment.paid': async (event) => { await fulfil(event.data.payment!.id); },
	'user.deleted': async (event) => { await forget(event.data.user!.id); }
}));
```

The handler checks the Ed25519 signature over `<X-Timestamp>.<raw body>`, refuses timestamps older
than 5 minutes, refuses an event of the other kind of environment (`OXARIUM_ENVIRONMENT_KIND`, or
`environment` outside Oxarium), and skips an event id it has already handled (answering 200). A handler that
throws answers 500, so the delivery is retried. The default memory of handled ids is per process:
with several instances pass `{ store }` backed by a table with a unique event id.

Without a framework, or with keys pinned from the dashboard instead of fetched:

```ts
import { createWebhookVerifier } from '@oxarium/sdk/webhooks';
const verifier = createWebhookVerifier({ keys: [{ key_id: 'wk-1', public_key: '…' }], environment: 'production' });
const event = await verifier.verify(rawBody, request.headers);   // the bytes as received
```

## Verifying tokens in another service

```ts
import { createVerifier } from '@oxarium/sdk/jwt';
const verifier = createVerifier({ issuer: `${process.env.OXARIUM_API_URL}/auth/v1` });
const claims = await verifier.verify(bearerToken);   // ES256 only; iss, aud, exp checked; keys cached
```

This takes access tokens (`user.accessToken`). Production and every preview have an issuer of their
own, so a preview's token is refused in production. An ID token is refused as well: it tells the app
who signed in, and gives nobody access. To check one, pass the client id as `audience`.

## Errors

Every failure is an `OxariumError` with `code` (the API's problem code, e.g. `insufficient_balance`,
`user_required`, `no_payment_connection`, `rate_limited`, `no_room`, or `network`, `invalid_token`,
`invalid_signature`, `signed_out`, `configuration` from the SDK itself), `status`, `errors`
(field errors), `requestId` and `retryAfter`.

## Security notes

- Authorization code with PKCE `S256` only. `state` and `nonce` are checked in constant time; the
  callback is refused without the cookie of the browser that started the sign-in, and when the
  answer does not name this environment's issuer (`iss`, RFC 9207).
- Session cookie `__Host-oxa_session`: AES-256-GCM with a key derived (HKDF-SHA-256) from the
  secret key. Rotating the secret key signs everyone out of the app.
- Refresh tokens are rotated on every use. Concurrent requests in one process share one refresh.
- Tokens: ES256 only, exact issuer and audience, 30 s of clock difference. A session holds an access
  token; an ID token is taken nowhere but at the callback.
- The SDK only ever talks to the project's API host and never follows redirects with a key or token.

## From 0.1 to 0.2

Each project now issues its own tokens, at its own address, and each preview has an address below it.
Go in this order:

1. Update the server to 0.1.0 or newer. It adds the new variables; apps on version 0.1 go on working.
2. Deploy your app again with version 0.2 of this package. Variables reach an app when it is deployed.
   People stay signed in; in a preview they sign in once more.

Server 0.2.0 will no longer sign anybody in to an app that is on version 0.1.

| 0.1 | 0.2 |
| --- | --- |
| `OXARIUM_AUTH_ISSUER` | `OXARIUM_API_URL` and `OXARIUM_SIGN_IN_URL` (the old one is not read) |
| `oxarium({ issuer })` | `oxarium({ apiUrl, signInUrl })` |
| `createVerifier({ issuer, audience: clientId })` | ``createVerifier({ issuer: `${apiUrl}/auth/v1` })`` |
| `createWebhookVerifier({ issuer, clientId })` | `createWebhookVerifier({ apiUrl })` |
| `ox.verifyToken(token)` takes ID tokens too | access tokens only |

An app that checks `process.env.OXARIUM_AUTH_ISSUER` to see whether sign-in is on should check
`process.env.OXARIUM_CLIENT_ID` instead.

## Development

```sh
npm run ci      # type check, tests (in-process mock of the endpoints), build, size budgets
bun test/smoke.ts
```

Size budgets live in `scripts/size.mjs` and fail CI when exceeded.

## Licence

[Apache License 2.0](LICENSE) (`Apache-2.0`). Contributions: see [CONTRIBUTING.md](CONTRIBUTING.md).
