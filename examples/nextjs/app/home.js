'use client';

import { checkout, login, logout, track } from '@oxarium/sdk/client';
import { useState } from 'react';

/** The interactive part. `initial` comes from the server component, so nothing flashes. */
export default function Home({ initial }) {
  const [me, setMe] = useState(initial);
  const [message, setMessage] = useState('');
  const load = () => fetch('/api/me').then((r) => r.json()).then(setMe);

  async function createReport() {
    track('report_clicked');
    const response = await fetch('/api/report', {
      method: 'POST',
      body: JSON.stringify({ id: crypto.randomUUID() }),
    });
    const body = await response.json();
    setMessage(response.ok ? body.report : `Not created: ${body.code}`);
    await load();
  }

  if (!me.user) {
    return (
      <main>
        <h1>Oxarium SDK example</h1>
        <button onClick={() => login()}>Sign in</button>
      </main>
    );
  }
  return (
    <main>
      <h1>Hello, {me.user.name ?? me.user.email}</h1>
      <p>Credits: {me.credits}</p>
      {me.pro ? (
        <button onClick={createReport}>Create a report (1 credit)</button>
      ) : (
        <button onClick={() => checkout('pro_monthly')}>Upgrade to Pro</button>
      )}
      <p role="status">{message}</p>
      <button onClick={() => logout()}>Sign out</button>
    </main>
  );
}
