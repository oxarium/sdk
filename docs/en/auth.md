# Add sign-in to an app in 5 minutes

You will add three routes and read the signed-in user. The browser never sees a token: the
session is an encrypted, `HttpOnly` cookie.

## 1. Install

```sh
npm install https://github.com/oxarium/sdk/releases/download/v0.2.0/oxarium-sdk-0.2.0.tgz
```

## 2. Add the three routes

Hono:

```js
import { isOxariumError, oxarium } from '@oxarium/sdk';
import { Hono } from 'hono';

const ox = oxarium();
const app = new Hono();
app.get('/auth/login', ox.auth.login());
app.get('/auth/callback', ox.auth.callback());
app.post('/auth/logout', ox.auth.logout());
```

Next.js (App Router), one file per route:

```js
// app/auth/login/route.js
import { oxarium } from '@oxarium/sdk';
export const GET = oxarium().auth.login();
// app/auth/callback/route.js: export const GET = oxarium().auth.callback();
// app/auth/logout/route.js:   export const POST = oxarium().auth.logout();
```

Create the client once (`lib/oxarium.js`) and import it everywhere; the example apps do.

## 3. Read the user

```js
app.get('/api/me', async (c) => {
  const user = await ox.auth.requireUser(c);
  return c.json({ id: user.id, email: user.email, plan: user.attributes.plan });
});

// Signed out: requireUser throws. Answer with what the SDK prepared:
// 401 for API calls, a redirect to /auth/login for page loads.
app.onError((error) => (isOxariumError(error) && error.response) || new Response(null, { status: 500 }));
```

`ox.auth.getUser(request)` answers `null` instead of throwing.

With plain `Request`/`Response` (Next.js route handlers, Bun, Deno, workers), wrap your answer
so a refreshed session cookie reaches the browser:

```js
export async function GET(request) {
  const user = await ox.auth.getUser(request);
  return ox.auth.respond(request, Response.json({ email: user?.email ?? null }));
}
```

## 4. Add the buttons

```js
import { login, logout } from '@oxarium/sdk/client';

signInButton.onclick = () => login();   // comes back to the current page
signOutButton.onclick = () => logout(); // a form post; a link could be triggered by any site
```

That is all. Deploy, open the app, sign in.

## Things you will want next

- **Send someone back to a page:** `/auth/login?return_to=/pricing`. Only paths of your own app
  are accepted.
- **Know at once when a user is banned or signs out elsewhere:**
  `ox.auth.requireUser(request, { fresh: true })` asks the server; use it before
  sensitive actions. Without it a session is trusted for up to 10 minutes.
- **Store facts about a user** (plan, role): `await ox.users.setAttributes(user.id, { plan: 'pro' })`,
  read as `user.attributes.plan`. Define the attributes in the dashboard first.
- **A static front end with its own API service** (the Vite + Hono template): mount the API
  under the web service's hostname (`mount = { service = "web", path = "/api" }` in
  `oxarium.toml`), so the browser sees one origin. Mount the
  routes under `/api`, tell the SDK with
  `oxarium({ routes: { login: '/api/auth/login', callback: '/api/auth/callback', logout: '/api/auth/logout', checkout: '/api/billing/checkout' } })`,
  and pass the same paths to the buttons: `login({ routes: { login: '/api/auth/login' } })`.
  Two hostnames of the platform's app domain never share a session. On your own domain
  (`app.example.com` and `api.example.com`) they can: use
  `oxarium({ webOrigins: ['https://app.example.com'] })` and call the API with
  `credentials: 'include'`.
- **Next.js server components** read the user from the request headers:
  `const user = await ox.auth.getUser(await headers())` (`headers` from `next/headers`). They
  cannot set cookies, so this call never refreshes a session. Refreshing is the proxy's job:

  ```js
  // proxy.js (Next.js 16; `middleware.js` exporting `middleware` on Next.js 15)
  import { ox } from './lib/oxarium.js';
  export const proxy = ox.auth.middleware({ protect: ['/dashboard'] }); // protect is optional
  export const config = { matcher: ['/((?!_next/|_oxarium/|favicon.ico).*)'] };
  ```

  It runs in front of every matched page and route, refreshes a session that is about to
  expire, sets the new cookie on the browser and hands it to the page rendered by the same
  request. A page the matcher leaves out sees an expired session as signed out.
- **Behind a proxy** the app may see its own address as `http://localhost:8080`, and sign-in
  would return there. Set `OXARIUM_URL` (or `oxarium({ appUrl })`) to the public address,
  e.g. `https://app.example.com`.
- **Running outside Oxarium:** set the four variables yourself, or pass
  `oxarium({ apiUrl, signInUrl, clientId, secretKey })`. The project's **Sign-in** in the console shows
  the API URL, the client id and the address of the sign-in page; `OXARIUM_SIGN_IN_URL` is that address
  without its path. **Rotate** there shows a new secret key once. On edge runtimes pass the bindings:
  `oxarium({ env })`.
- **On your own machine:** add `http://localhost:3000/auth/callback` to the project's redirect
  addresses. The variables decide where you sign in: a preview's have an `OXARIUM_API_URL` that ends
  in `/preview/<name>`, and with them you sign in to that preview.

## What the SDK does for you

Authorization code with PKCE (S256), `state`, `nonce` and the answer's issuer checked, tokens verified
against the project's keys (ES256, exact issuer and audience), refresh tokens rotated, session cookie
`__Host-oxa_session` (`HttpOnly`, `Secure`, `SameSite=Lax`, AES-256-GCM). Rotating the secret
key signs everyone out.
