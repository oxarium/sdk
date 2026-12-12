# Example apps

One per template the CLI ships (`oxa init`). Each shows sign-in, a paid feature gated by
`hasAccess`, a ledger balance and analytics, and each is run by the SDK's own tests
(`test/examples.test.ts`) against an in-process stand-in for the platform.

| Example | Shape | App code |
| --- | --- | --- |
| [`nextjs`](nextjs) | One Next.js service: route handlers for auth, checkout and the API, a client page. | 113 lines |
| [`vite-hono`](vite-hono) | Two services: a static Vite front end and a Hono API on another hostname. | 111 lines |

What the app does, in both:

1. **Sign in.** `/auth/login`, `/auth/callback`, `/auth/logout` are the SDK's handlers.
2. **`/me`** answers who is signed in, whether they hold the `pro` entitlement, and their
   `ai_credits` balance.
3. **Upgrade.** The button opens `/billing/checkout?product=pro_monthly`.
4. **The paid feature** (`POST /report`): 401 signed out, 402 without `pro`, otherwise it
   debits one credit (once per click, whatever the retries) and counts a `report_created` event.
5. **Analytics.** The page loads the cookieless tag and counts `report_clicked`.

To run one on Oxarium: copy it over a fresh `oxa init` of the same template, create a product
`pro_monthly` that grants `pro` and a ledger `ai_credits` in the dashboard, and deploy. For
`vite-hono`, set `WEB_ORIGIN` on the API and `VITE_API_URL` on the front end, and give both a
hostname on the same site (`app.example.com`, `api.example.com`).
