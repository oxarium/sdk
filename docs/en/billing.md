# Sell a plan and gate a feature on it

You will send a signed-in user to pay, then let only payers use a feature. Before you start:
create a product in the dashboard (Billing → Products) that grants an entitlement, for example
product `pro_monthly` granting `pro`, and connect a payment provider.

## 1. Add the checkout route

```js
// Hono
app.get('/billing/checkout', ox.billing.checkout());
// Next.js: app/billing/checkout/route.js
export const GET = ox.billing.checkout();
```

It creates a payment for the signed-in user (signed-out visitors sign in first) and redirects
to the pay page. After paying, the user returns to the page they came from.

## 2. Add the button

```js
import { checkout } from '@oxarium/sdk/client';

upgradeButton.onclick = () => checkout('pro_monthly');
```

## 3. Gate the feature

```js
app.post('/api/report', async (c) => {
  const user = await ox.auth.requireUser(c);
  if (!(await ox.billing.hasAccess(user, 'pro'))) {
    return c.json({ code: 'upgrade_required' }, 402);
  }
  return c.json({ report: await buildReport(user) });
});
```

`hasAccess` asks the platform and remembers the answer for 30 seconds per user, so it is cheap
to call on every request. A payment therefore shows up within 30 seconds; to react at once,
handle the `payment.paid` webhook ([webhooks](webhooks.md)).

Check the entitlement (`pro`), not the product (`pro_monthly`): a yearly product can grant the
same entitlement later without a code change.

## Things you will want next

- **Choose where the payer lands:**
  `ox.billing.checkout({ successUrl: 'https://app.example.com/welcome', cancelUrl: 'https://app.example.com/pricing' })`.
- **Create the checkout yourself** (a custom amount, metadata, a guest):

  ```js
  const { url, paymentId } = await ox.billing.createCheckout({
    product: 'ebook',
    customer: { email: 'buyer@example.com' }, // or `user`
    successUrl: 'https://app.example.com/thanks',
    cancelUrl: 'https://app.example.com/',
    metadata: { campaign: 'launch' },
  });
  ```

  Guests can buy one-time products only; a subscription needs a user (`user_required`).
- **Read a payment:** `(await ox.billing.getPayment(paymentId)).status` is `pending`,
  `awaiting_review`, `paid`, `failed`, `expired` or `refunded`.
- **List what a user has:** `ox.billing.entitlements(user)`, `ox.billing.subscriptions(user)`.
- **Amounts** are whole numbers of the currency's smallest unit (`150000` for Rp 150.000,
  `1999` for $19.99). The SDK refuses fractions.

## Errors worth handling

| `error.code` | Meaning |
| --- | --- |
| `no_payment_connection` | No payment provider is connected for this environment yet. |
| `user_required` | The product is a subscription and the checkout has no user. |
| `validation_failed` | A field is wrong; `error.errors` names it. |
