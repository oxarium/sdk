# Charge credits per use

A ledger keeps a balance per user: AI credits, tokens, minutes. You will give credits, spend
them, and show the balance. Before you start: create a ledger in the dashboard
(Billing → Ledgers), for example `ai_credits`.

## 1. Spend credits when the work is done

```js
import { isOxariumError } from '@oxarium/sdk';

app.post('/api/summarize', async (c) => {
  const user = await ox.auth.requireUser(c);
  const { jobId, text } = await c.req.json();
  try {
    await ox.ledger.debit('ai_credits', user, 5, { reason: 'summary', idempotencyKey: `summary-${jobId}` });
  } catch (error) {
    if (isOxariumError(error, 'insufficient_balance')) return c.json({ code: 'no_credits' }, 402);
    throw error;
  }
  return c.json({ summary: await summarize(text) });
});
```

The `idempotencyKey` (8 to 100 characters) is what makes a retry safe: the same key is applied
once, and a repeat answers the first result with `replayed: true`. Use the id of the thing
being paid for, never a random value made on the server per request.

A debit that would take the balance below its floor moves nothing and throws
`insufficient_balance`.

## 2. Give credits

```js
await ox.ledger.credit('ai_credits', user, 100, {
  reason: 'welcome',
  idempotencyKey: `welcome-${user.id}`,
});
```

To sell credits, make a product that credits the ledger when it is paid (dashboard) and send
the user to its checkout ([billing](billing.md)); no code is needed for the top-up itself.

## 3. Show the balance

```js
const user = await ox.auth.requireUser(c);
const { ai_credits = 0 } = await user.balances; // read once per request, on first use
```

Or by user id, anywhere: `await ox.ledger.balance('ai_credits', userId)`.

## Things you will want next

- **History:** `const { data, next_cursor } = await ox.ledger.entries('ai_credits', { user })`.
- **Amounts are whole numbers.** Pick the smallest step you will ever charge as the unit
  (1 credit, or 1 token). The SDK refuses fractions and non-positive amounts before any request.
- **Charge after success or before?** Debit first when the work is expensive (then credit back
  with a key like `refund-<jobId>` if it fails); debit after when a free failure is acceptable.

## Errors worth handling

| `error.code` | Meaning |
| --- | --- |
| `insufficient_balance` | Nothing moved. The problem document carries the current balance (`error.problem`). |
| `idempotency_key_reused` | The same key was sent with a different amount or user: a bug in the caller. |
| `validation_failed` | Amount or key is not acceptable; `error.errors` names the field. |
