import { beforeEach, describe, expect, it } from 'vitest';
import { isOxariumError, oxarium, type Oxarium, OxariumError } from '../src/index.js';
import { APP, CLIENT_ID, createMock, ISSUER, Jar, type Mock, type MockUser, SECRET_KEY } from './mock.js';

let mock: Mock;
let ox: Oxarium;
let user: MockUser;

beforeEach(async () => {
	mock = await createMock();
	user = mock.addUser();
	ox = oxarium({ issuer: ISSUER, clientId: CLIENT_ID, secretKey: SECRET_KEY, appUrl: APP, fetch: mock.fetch, now: mock.now });
});

async function signedIn(): Promise<Jar> {
	const jar = new Jar();
	const started = await ox.auth.login()(new Request(`${APP}/auth/login`));
	jar.take(started);
	const back = mock.authorize(started.headers.get('location')!, user);
	jar.take(await ox.auth.callback()(new Request(back, { headers: { cookie: jar.header } })));
	return jar;
}

describe('users', () => {
	it('reads a user and sets attributes with the secret key', async () => {
		expect((await ox.users.get(user.id)).email).toBe('rani@example.com');
		expect((await ox.users.setAttributes(user, { plan: 'pro' })).attributes.plan).toBe('pro');
		expect(mock.calls.at(-1)!.headers.get('authorization')).toBe(`Bearer ${SECRET_KEY}`);
		expect((await ox.users.list({ email: 'rani@example.com' })).data).toHaveLength(1);
		expect(await ox.users.verifySession(`sid_${user.id}`)).toEqual({ active: true, user_id: user.id });
	});

	it('typed errors mirror the problem codes', async () => {
		const error = await ox.users.setAttributes(user, { plan: 'gold' }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(OxariumError);
		expect(error).toMatchObject({ code: 'validation_failed', status: 422, requestId: 'req_1', errors: [{ field: 'plan', code: 'invalid_option' }] });
		await expect(ox.users.get('missing')).rejects.toMatchObject({ code: 'not_found', status: 404 });
		const wrongKey = oxarium({ issuer: ISSUER, clientId: CLIENT_ID, secretKey: 'oxs_wrong', fetch: mock.fetch });
		await expect(wrongKey.users.get(user.id)).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
		mock.state.down = true;
		await expect(ox.users.get(user.id)).rejects.toMatchObject({ code: 'network', status: 0 });
	});

	it('a user id cannot reach another path', async () => {
		await expect(ox.users.get('../checkouts')).rejects.toMatchObject({ code: 'not_found' });
		expect(mock.calls.at(-1)!.path).toBe('/v1/users/..%2Fcheckouts');
		await expect(ox.users.get(`${user.id}?x=1#`)).rejects.toMatchObject({ code: 'not_found' });
		// A URL has no way to say `..` as a name: nothing is asked.
		const asked = mock.calls.length;
		for (const id of ['.', '..']) {
			await expect(ox.users.setAttributes(id, { plan: 'pro' })).rejects.toMatchObject({ code: 'not_found' });
			await expect(ox.billing.getPayment(id)).rejects.toMatchObject({ code: 'not_found' });
		}
		expect(mock.calls.length).toBe(asked);
	});
});

describe('billing', () => {
	it('creates a checkout for a user and reads the payment back', async () => {
		const checkout = await ox.billing.createCheckout({
			product: 'pro_monthly',
			user,
			successUrl: `${APP}/thanks`,
			cancelUrl: `${APP}/pricing`,
			metadata: { plan: 'pro' }
		});
		expect(checkout.url).toBe(`${ISSUER}/pay/${checkout.paymentId}`);
		expect(Date.parse(checkout.expiresAt!)).toBeGreaterThan(mock.now());
		expect(JSON.parse(mock.calls.at(-1)!.body)).toEqual({
			product: 'pro_monthly',
			user_id: user.id,
			success_url: `${APP}/thanks`,
			cancel_url: `${APP}/pricing`,
			metadata: { plan: 'pro' }
		});
		expect((await ox.billing.getPayment(checkout.paymentId!)).status).toBe('pending');
		expect((await ox.billing.listPayments({ user })).data).toHaveLength(1);
	});

	it('a guest can buy one-time products only', async () => {
		const guest = { customer: { email: 'tamu@example.com' }, successUrl: APP, cancelUrl: APP };
		expect((await ox.billing.createCheckout({ product: 'ebook', ...guest })).url).toContain('/pay/');
		await expect(ox.billing.createCheckout({ product: 'pro_monthly', ...guest })).rejects.toMatchObject({ code: 'user_required', status: 422 });
		await expect(ox.billing.createCheckout({ product: 'topup', user, amount: 10.5, successUrl: APP, cancelUrl: APP })).rejects.toMatchObject({ code: 'validation_failed' });
	});

	it('hasAccess: unexpired grants only, cached 30 seconds per user', async () => {
		const soon = new Date(mock.now() + 45_000).toISOString();
		mock.entitlements.set(user.id, [
			{ entitlement: 'pro', expires_at: soon, source: 'subscription' },
			{ entitlement: 'ebook', expires_at: null, source: 'payment' },
			{ entitlement: 'old', expires_at: new Date(mock.now() - 1000).toISOString(), source: 'manual' }
		]);
		const before = mock.calls.length;
		expect(await ox.billing.hasAccess(user, 'pro')).toBe(true);
		expect(await ox.billing.hasAccess(user.id, 'ebook')).toBe(true);
		expect(await ox.billing.hasAccess(user, 'old')).toBe(false);
		expect(await ox.billing.hasAccess(user, 'team')).toBe(false);
		expect(mock.calls.length - before).toBe(1);
		// Still cached, but the grant itself has run out: the clock decides, not the cache.
		mock.advance(29);
		expect(await ox.billing.hasAccess(user, 'pro')).toBe(true);
		mock.entitlements.set(user.id, []);
		mock.advance(2);
		expect(await ox.billing.hasAccess(user, 'ebook')).toBe(false);
		expect(mock.calls.length - before).toBe(2);
	});

	it('a checkout makes hasAccess ask again for that user', async () => {
		expect(await ox.billing.hasAccess(user, 'pro')).toBe(false);
		await ox.billing.createCheckout({ product: 'pro_monthly', user, successUrl: APP, cancelUrl: APP });
		// Paid within the cache's 30 seconds: the page the user comes back to knows.
		mock.entitlements.set(user.id, [{ entitlement: 'pro', expires_at: null, source: 'subscription' }]);
		expect(await ox.billing.hasAccess(user, 'pro')).toBe(true);
	});

	it('a "no" is trusted for 3 seconds, a "yes" for 30', async () => {
		const before = mock.calls.length;
		expect(await ox.billing.hasAccess(user, 'pro')).toBe(false);
		// Granted without this process knowing: a checkout on another replica, a late notification.
		mock.entitlements.set(user.id, [{ entitlement: 'pro', expires_at: null, source: 'subscription' }]);
		mock.advance(2);
		expect(await ox.billing.hasAccess(user, 'pro')).toBe(false);
		mock.advance(2);
		expect(await ox.billing.hasAccess(user, 'pro')).toBe(true);
		mock.entitlements.set(user.id, []);
		mock.advance(20);
		expect(await ox.billing.hasAccess(user, 'pro')).toBe(true);
		expect(mock.calls.length - before).toBe(2);
	});

	it('a failed entitlement read is not cached', async () => {
		mock.state.down = true;
		await expect(ox.billing.hasAccess(user, 'pro')).rejects.toMatchObject({ code: 'network' });
		mock.state.down = false;
		mock.entitlements.set(user.id, [{ entitlement: 'pro', expires_at: null, source: 'manual' }]);
		expect(await ox.billing.hasAccess(user, 'pro')).toBe(true);
	});

	it('the checkout route creates a payment for the signed-in user and redirects', async () => {
		const jar = await signedIn();
		const route = ox.billing.checkout();
		const request = (path: string, headers: Record<string, string> = {}) =>
			new Request(APP + path, { headers: { cookie: jar.header, accept: 'text/html', ...headers } });
		const response = await route(request('/billing/checkout?product=pro_monthly', { referer: `${APP}/pricing` }));
		expect(response.status).toBe(303);
		expect(response.headers.get('location')).toMatch(new RegExp(`^${ISSUER}/pay/`));
		expect(JSON.parse(mock.calls.at(-1)!.body)).toMatchObject({ user_id: user.id, success_url: `${APP}/pricing` });

		expect((await route(request('/billing/checkout?product=../x'))).status).toBe(400);
		expect((await route(request('/billing/checkout?product=pro_monthly', { 'sec-fetch-site': 'cross-site' }))).status).toBe(403);
		const signedOut = await route(new Request(`${APP}/billing/checkout?product=pro_monthly`, { headers: { accept: 'text/html' } }));
		expect(signedOut.headers.get('location')).toBe('/auth/login?return_to=%2Fbilling%2Fcheckout%3Fproduct%3Dpro_monthly');
		// A foreign referer is never where the payer is sent back to.
		await route(request('/billing/checkout?product=pro_monthly', { referer: 'https://evil.example/x' }));
		expect(JSON.parse(mock.calls.at(-1)!.body)).toMatchObject({ success_url: `${APP}/` });
	});
});

describe('ledger', () => {
	const move = (key: string) => ({ reason: 'summary', idempotencyKey: key });

	it('credits, debits and reads balances as whole numbers', async () => {
		expect((await ox.ledger.credit('ai_credits', user, 20, move('topup-0001'))).balance_after).toBe(20);
		const entry = await ox.ledger.debit('ai_credits', user, 5, { ...move('job-000001'), reference: 'doc 7' });
		expect(entry).toMatchObject({ direction: 'debit', amount: 5, balance_after: 15, replayed: false, reference: 'doc 7' });
		expect(mock.calls.at(-1)!.headers.get('idempotency-key')).toBe('job-000001');
		expect(await ox.ledger.balances(user)).toEqual({ ai_credits: 15 });
		expect(await ox.ledger.balance('ai_credits', user)).toBe(15);
		expect(await ox.ledger.balance('unknown', user)).toBe(0);
		expect((await ox.ledger.entries('ai_credits', { user })).data).toHaveLength(2);
	});

	it('a debit sent twice is applied once', async () => {
		await ox.ledger.credit('ai_credits', user, 20, move('topup-0001'));
		const first = await ox.ledger.debit('ai_credits', user, 5, move('job-000001'));
		const second = await ox.ledger.debit('ai_credits', user, 5, move('job-000001'));
		expect(second).toMatchObject({ id: first.id, replayed: true, balance_after: 15 });
		expect(await ox.ledger.balance('ai_credits', user)).toBe(15);
		await expect(ox.ledger.debit('ai_credits', user, 6, move('job-000001'))).rejects.toMatchObject({ code: 'idempotency_key_reused', status: 409 });
	});

	it('a debit past the floor moves nothing and says what is there', async () => {
		await ox.ledger.credit('ai_credits', user, 3, move('topup-0001'));
		const error = await ox.ledger.debit('ai_credits', user, 5, move('job-000002')).catch((e: unknown) => e);
		expect(isOxariumError(error, 'insufficient_balance')).toBe(true);
		expect((error as OxariumError).problem.balance).toBe(3);
		expect(await ox.ledger.balance('ai_credits', user)).toBe(3);
	});

	it('refuses fractions, non-positive amounts and missing keys before any request', async () => {
		const before = mock.calls.length;
		for (const amount of [0, -1, 1.5, Number.NaN, 2 ** 60]) {
			await expect(ox.ledger.debit('ai_credits', user, amount, move('job-000003'))).rejects.toMatchObject({ code: 'validation_failed' });
		}
		await expect(ox.ledger.debit('ai_credits', user, 1, { reason: 'x', idempotencyKey: 'short' })).rejects.toMatchObject({ code: 'validation_failed' });
		await expect(ox.ledger.debit('ai_credits', user, 1, undefined as never)).rejects.toMatchObject({ code: 'validation_failed' });
		expect(mock.calls.length).toBe(before);
	});

	it('user.balances reads once per request, and only when used', async () => {
		await ox.ledger.credit('ai_credits', user, 7, move('topup-0001'));
		const jar = await signedIn();
		const before = mock.calls.length;
		const signed = await ox.auth.requireUser(new Request(`${APP}/`, { headers: { cookie: jar.header } }));
		expect(mock.calls.length).toBe(before);
		expect((await signed.balances).ai_credits).toBe(7);
		expect((await signed.balances).ai_credits).toBe(7);
		expect(mock.calls.length - before).toBe(1);
	});
});

describe('analytics', () => {
	it('counts a custom event for a user and never throws', async () => {
		expect(await ox.analytics.track('report_exported', { user })).toBe(true);
		expect(mock.events).toEqual([{ name: 'report_exported', user_id: user.id }]);
		expect(await ox.analytics.track('Bad Name')).toBe(false);
		expect(mock.events).toHaveLength(1);
		expect(await ox.analytics.track('plan_bought', { user, props: { plan: 'pro' }, revenue: { minor: 150000, currency: 'IDR' } })).toBe(true);
		expect(mock.events[1]).toEqual({ name: 'plan_bought', user_id: user.id, props: { plan: 'pro' }, revenue_minor: 150000, currency: 'IDR' });
		mock.state.down = true;
		expect(await ox.analytics.track('report_exported')).toBe(false);
	});
});

describe('transport', () => {
	it('never follows a redirect with the key, and only ever talks to the issuer', async () => {
		const seen: RequestInit[] = [];
		const spy = oxarium({
			issuer: ISSUER,
			clientId: CLIENT_ID,
			secretKey: SECRET_KEY,
			fetch: (input, init) => {
				seen.push(init!);
				return mock.fetch(input, init);
			}
		});
		await spy.users.get(user.id);
		expect(seen.every((init) => init.redirect === 'manual')).toBe(true);
		expect(mock.calls.every((call) => !call.path.includes(SECRET_KEY))).toBe(true);
	});
});
