import { checkout, login, logout, track } from '@oxarium/sdk/client';

// The API is the `/api` path of this page's own hostname (locally: the proxy in vite.config.js).
const api = (path) => `/api${path}`;
const routes = { login: api('/auth/login'), logout: api('/auth/logout'), checkout: api('/billing/checkout') };
const $ = (id) => document.getElementById(id);

async function load() {
  const me = await fetch(api('/me')).then((r) => r.json());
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
    body: JSON.stringify({ id: crypto.randomUUID() }),
  });
  const body = await response.json();
  $('message').textContent = response.ok ? body.report : `Not created: ${body.code}`;
  await load();
};

load();
