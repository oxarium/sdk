# React to payments and user changes

Oxarium calls your app when something happens: a payment is paid, a subscription ends, a user
is deleted. You will add one route that verifies each call and runs your code once per event.
Before you start: add the endpoint URL in the dashboard (Webhooks), for example
`https://app.example.com/webhooks/oxarium`.

## 1. Add the route

```js
// Hono
app.post('/webhooks/oxarium', ox.webhooks.handler({
  'payment.paid': async (event) => {
    await fulfil(event.data.payment.id);
  },
  'user.deleted': async (event) => {
    await forget(event.data.user.id);
  },
}));

// Next.js: app/webhooks/oxarium/route.js
export const POST = ox.webhooks.handler({ 'payment.paid': async (event) => { /* … */ } });
```

The handler:

- checks the Ed25519 signature over the exact bytes received, with the project's public keys
  (fetched from `OXARIUM_API_URL` and cached);
- refuses calls older than 5 minutes;
- refuses an event of the other kind of environment (see below);
- answers 200 without running your code for an event id it has already handled;
- answers 500 when your code throws, so Oxarium tries again later.

Events you do not list are answered 200 and ignored.

## 2. Make it safe to run twice

Deliveries are at least once. The built-in memory of handled events lives in one process and
is lost on restart, so make the work itself safe to repeat, or give the handler a durable store:

```js
const store = {
  has: async (id) => Boolean(await db.get('select 1 from webhook_events where id = $1', [id])),
  add: async (id) => { await db.run('insert into webhook_events (id) values ($1) on conflict do nothing', [id]); },
};
app.post('/webhooks/oxarium', ox.webhooks.handler(handlers, { store }));
```

## 3. Try it

The dashboard's Webhooks page sends a test event and shows each delivery with your answer.

## Events

| Type | When |
| --- | --- |
| `user.created`, `user.updated`, `user.deleted`, `user.banned`, `user.unbanned`, `user.disconnected` | A user of your project changes. |
| `payment.paid`, `payment.failed`, `payment.expired`, `payment.refunded` | A payment changes state. |
| `subscription.started`, `subscription.renewed`, `subscription.ending`, `subscription.expired`, `subscription.canceled` | A subscription changes. |
| `ledger.credited`, `ledger.debited` | A ledger balance moves. |

Every event has `id`, `type`, `created_at`, `environment` and `data`.

## Production and previews

A preview signs its events with a key of its own, and every event says which kind of environment
it comes from (`environment`: `production` or `preview`). The handler refuses an event of the
other kind as it refuses a wrong signature, so a preview's test payment never runs production's
code. On Oxarium the kind is read from `OXARIUM_ENVIRONMENT_KIND`. Anywhere else, give it:

```js
const ox = oxarium({ environment: 'production' });
```

Without it, verifying throws `configuration` and the handler answers 503.

## Without the handler

On a framework that gives you the raw body yourself:

```js
const event = await ox.webhooks.verify(rawBody, request.headers); // throws `invalid_signature`
```

To verify without the secret key, or with keys pinned from the dashboard instead of fetched:

```js
import { createWebhookVerifier } from '@oxarium/sdk/webhooks';

const verifier = createWebhookVerifier({
  keys: [{ key_id: 'wk-1', public_key: '…' }],
  environment: 'production', // the kind of the environment whose Webhooks page the keys came from
});
const event = await verifier.verify(rawBody, request.headers);
```

Pass the body exactly as received (a string or bytes). A body that was parsed and serialised
again no longer matches its signature.
