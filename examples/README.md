# Example apps

One per template the CLI ships (`oxa init`). Each shows sign-in, a paid feature gated by
`hasAccess`, a ledger balance and analytics, and each is run by the SDK's own tests
(`test/examples.test.ts`) against an in-process stand-in for the platform.

| Example | Shape | App code |
| --- | --- | --- |
| [`nextjs`](nextjs) | One Next.js service: a proxy that keeps the session fresh, a server component that reads the user, route handlers for auth, checkout and the API. | 152 lines |
| [`vite-hono`](vite-hono) | Two services on one hostname: a static Vite front end, and a Hono API under `/api`. | 121 lines |

What the app does, in both:

1. **Sign in.** `/auth/login`, `/auth/callback`, `/auth/logout` are the SDK's handlers (under
   `/api` in `vite-hono`, like every route below).
2. **`/me`** answers who is signed in, whether they hold the `pro` entitlement, and their
   `ai_credits` balance.
3. **Upgrade.** The button opens `/billing/checkout?product=pro_monthly`.
4. **The paid feature** (`POST /report`): 401 signed out, 402 without `pro`, otherwise it
   debits one credit (once per click, whatever the retries) and counts a `report_created` event.
5. **Analytics.** The page loads the cookieless tag and counts `report_clicked`.

To run one on Oxarium: copy it over a fresh `oxa init` of the same template, create a product
`pro_monthly` that grants `pro` and a ledger `ai_credits` in the dashboard, and deploy. For
`vite-hono`, mount the API under the web service's hostname in `oxarium.toml`:

```toml
[services.api]
public = false
mount = { service = "web", path = "/api" }
```

Nothing else is configured (no CORS, no API address at build time). The platform passes the
path on unchanged (`/api/me` reaches the API as `/api/me`). Locally, `vite` proxies `/api` to
the API on port 8080.
