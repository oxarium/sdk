import { checkout, login, logout, track } from '@oxarium/sdk/client';

// Set at build time (oxarium.toml: build_env). Locally: VITE_API_URL=http://localhost:8080
const api = (path) => new URL(path, import.meta.env.VITE_API_URL).href;
// The auth and checkout routes live on the API; sign-in comes back to this page.
const routes = { login: api('/auth/login'), logout: api('/auth/logout'), checkout: api('/billing/checkout') };
const $ = (id) => document.getElementById(id);

async function load() {
  const me = await fetch(api('/me'), { credentials: 'include' }).then((r) => r.json());
  $('sign-in').hidden = Boolean(me.user);
  $('sign-out').hidden = !me.user;
  $('report').hidden = !me.user || !me.pro;
  $('upgrade').hidden = !me.user || me.pro;
  if (!me.user) return;
  $('hello').textContent = `Hello, ${me.user.name ?? me.user.email}`;
  $('credits').textContent = `Credits: ${me.credits}`;
}

$('sign-in').onclick = () => login({ returnTo: location.href, routes });
$('sign-out').onclick = () => logout({ routes });
$('upgrade').onclick = () => checkout('pro_monthly', { routes });
$('report').onclick = async () => {
  track('report_clicked');
  const response = await fetch(api('/report'), {
    method: 'POST',
    credentials: 'include',
    body: JSON.stringify({ id: crypto.randomUUID() }),
  });
  const body = await response.json();
  $('message').textContent = response.ok ? body.report : `Not created: ${body.code}`;
  await load();
};

load();
