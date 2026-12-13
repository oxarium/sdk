import { headers } from 'next/headers';
import { loadMe } from '../lib/me.js';
import Home from './home.js';

// A server component: it reads the user from the request headers. It cannot set cookies, so it
// never refreshes the session; `proxy.js` did that in front of it.
export default async function Page() {
  return <Home initial={await loadMe(await headers())} />;
}
