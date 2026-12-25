// The same paths as the vitest suite, without a test runner, for runtimes other than Node:
//   bun test/smoke.ts   (Node runs the vitest suite instead)
import { oxarium } from '../src/index.js';
import { APP, createMock, Jar, OPTIONS, SIGN_IN_URL } from './mock.js';

function assert(condition: unknown, what: string): asserts condition {
	if (!condition) throw new Error(`smoke: ${what}`);
}

const mock = await createMock();
const user = mock.addUser();
const ox = oxarium({
	...OPTIONS,
	appUrl: APP,
	environment: 'production',
	fetch: mock.fetch,
	now: mock.now
});

// Sign-in with PKCE, sealed session cookie.
const jar = new Jar();
const started = await ox.auth.login()(new Request(`${APP}/auth/login?return_to=/home`));
jar.take(started);
const finished = await ox.auth.callback()(
	new Request(mock.authorize(started.headers.get('location')!, user), { headers: { cookie: jar.header } })
);
jar.take(finished);
assert(finished.headers.get('location') === `${APP}/home`, 'callback redirects to return_to');
const request = () => new Request(`${APP}/api/me`, { headers: { cookie: jar.header } });
assert((await ox.auth.requireUser(request())).email === user.email, 'user from the session cookie');

// Refresh with rotation.
mock.advance(600);
const later = request();
assert((await ox.auth.requireUser(later)).id === user.id, 'user after refresh');
jar.take(ox.auth.respond(later, new Response()));
assert(mock.state.tokenCalls === 2, 'one refresh');

// An access token is one, an ID token is not.
assert((await ox.verifyToken(await mock.accessToken(user))).sub === user.id, 'access token verified');
const identity = await mock.idToken(user);
assert(await ox.verifyToken(identity).then(() => false, (e: { code: string }) => e.code === 'invalid_token'), 'ID token refused');

// Ledger and billing.
await ox.ledger.credit('ai_credits', user, 10, { reason: 'top-up', idempotencyKey: 'smoke-topup-1' });
const debit = await ox.ledger.debit('ai_credits', user, 4, { reason: 'job', idempotencyKey: 'smoke-job-0001' });
assert(debit.balance_after === 6, 'debit moves the balance');
assert((await ox.billing.createCheckout({ product: 'pro_monthly', user, successUrl: APP, cancelUrl: APP })).url.startsWith(SIGN_IN_URL), 'checkout link');

// Webhook: Ed25519 signature, tamper refused.
const delivery = await mock.webhook('payment.paid', { payment: { id: 'pay_1' } });
assert((await ox.webhooks.verify(delivery.body, delivery.headers)).type === 'payment.paid', 'webhook verifies');
assert(
	await ox.webhooks.verify(delivery.body.replace('pay_1', 'pay_2'), delivery.headers).then(() => false, (e: { code: string }) => e.code === 'invalid_signature'),
	'tampered webhook refused'
);

const runtime = (globalThis as { Bun?: { version: string } }).Bun ? `Bun ${(globalThis as { Bun?: { version: string } }).Bun!.version}` : `Node ${process.version}`;
console.info(`smoke ok on ${runtime}`);
