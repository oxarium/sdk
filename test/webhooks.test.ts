import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryEventStore, oxarium, type Oxarium } from '../src/index.js';
import { createWebhookVerifier } from '../src/webhooks.js';
import { API_URL, APP, createMock, type Mock, OPTIONS, PREVIEW_URL } from './mock.js';

let mock: Mock;
let ox: Oxarium;

beforeEach(async () => {
	mock = await createMock();
	ox = oxarium({ ...OPTIONS, appUrl: APP, environment: 'production', fetch: mock.fetch, now: mock.now });
});

const refused = (promise: Promise<unknown>, reason: RegExp) =>
	expect(promise).rejects.toMatchObject({ code: 'invalid_signature', message: reason });

describe('webhook verification', () => {
	it('accepts a signed delivery and returns the event', async () => {
		const { body, headers, event } = await mock.webhook('payment.paid', { payment: { id: 'pay_1', status: 'paid' } });
		expect(await ox.webhooks.verify(body, headers)).toEqual(event);
		expect(await ox.webhooks.verify(new TextEncoder().encode(body), new Headers(headers))).toEqual(event);
		expect(mock.state.webhookKeyFetches).toBe(1);
	});

	it('refuses a changed body, timestamp or id', async () => {
		const { body, headers } = await mock.webhook('user.deleted', { user: { id: 'u1' } });
		await refused(ox.webhooks.verify(body.replace('u1', 'u2'), headers), /signature mismatch/);
		await refused(ox.webhooks.verify(`${body} `, headers), /signature mismatch/);
		await refused(ox.webhooks.verify(body, { ...headers, 'x-timestamp': String(Number(headers['x-timestamp']) + 1) }), /signature mismatch/);
		await refused(ox.webhooks.verify(body, { ...headers, 'x-event-id': 'evt_other' }), /event id mismatch/);
		await refused(ox.webhooks.verify(body, { ...headers, 'x-signature': 'AAAA' }), /malformed/);
		await refused(ox.webhooks.verify(body, { ...headers, 'x-signature': '' }), /headers missing/);
		await refused(ox.webhooks.verify(body, { ...headers, 'x-timestamp': 'now' }), /headers missing/);
	});

	it('refuses timestamps older than 5 minutes, and from the future', async () => {
		const seconds = Math.floor(mock.now() / 1000);
		await ox.webhooks.verify(...(await delivery({ at: seconds - 299 })));
		await refused(ox.webhooks.verify(...(await delivery({ at: seconds - 301 }))), /too old/);
		await refused(ox.webhooks.verify(...(await delivery({ at: seconds + 301 }))), /too old/);
		async function delivery(options: { at: number }) {
			const { body, headers } = await mock.webhook('user.updated', { user: { id: 'u1' } }, options);
			return [body, headers] as const;
		}
	});

	it('uses the key the delivery names; an unknown key is refused without refetching in a loop', async () => {
		const unknown = await mock.webhook('user.updated', { user: { id: 'u1' } }, { keyId: 'wk-9' });
		await refused(ox.webhooks.verify(unknown.body, unknown.headers), /signature mismatch/);
		await refused(ox.webhooks.verify(unknown.body, unknown.headers), /signature mismatch/);
		expect(mock.state.webhookKeyFetches).toBe(1);
		// Without a key id every published key is tried.
		const unnamed = await mock.webhook('user.updated', { user: { id: 'u1' } }, { keyId: null });
		await ox.webhooks.verify(unnamed.body, unnamed.headers);
	});

	it('works with pinned keys and no network', async () => {
		const response = await mock.fetch(`${API_URL}/.well-known/oxarium-webhook-keys`);
		const { keys } = (await response.json()) as { keys: { key_id: string; public_key: string }[] };
		const pinned = createWebhookVerifier({ keys, environment: 'production', now: mock.now, fetch: () => Promise.reject(new Error('no network')) });
		const { body, headers } = await mock.webhook('user.created', { user: { id: 'u1' } });
		expect((await pinned.verify(body, headers)).type).toBe('user.created');
		const foreign = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
		const raw = new Uint8Array(await crypto.subtle.exportKey('raw', foreign.publicKey));
		const wrong = createWebhookVerifier({
			keys: [{ key_id: 'wk-1', public_key: btoa(String.fromCharCode(...raw)) }],
			environment: 'production',
			now: mock.now
		});
		await refused(wrong.verify(body, headers), /signature mismatch/);
	});
});

describe('webhooks of production and of previews', () => {
	const verifierOf = (options: { apiUrl?: string; environment?: 'production' | 'preview'; env?: Record<string, string | undefined> }) =>
		createWebhookVerifier({ apiUrl: API_URL, fetch: mock.fetch, now: mock.now, ...options });
	const atPreview = { apiUrl: PREVIEW_URL, environment: 'preview' } as const;

	it('reads the kind from OXARIUM_ENVIRONMENT_KIND, and a preview reads its own keys', async () => {
		const preview = verifierOf({ apiUrl: PREVIEW_URL, env: { OXARIUM_ENVIRONMENT_KIND: 'preview' } });
		const { body, headers, event } = await mock.webhook('payment.paid', { payment: { id: 'pay_1' } }, { environment: 'preview' });
		expect(await preview.verify(body, headers)).toEqual(event);
		expect([mock.state.previewKeyFetches, mock.state.webhookKeyFetches]).toEqual([1, 0]);
	});

	it('takes the option over the variable', async () => {
		const production = verifierOf({ environment: 'production', env: { OXARIUM_ENVIRONMENT_KIND: 'preview' } });
		const { body, headers } = await mock.webhook('user.updated', { user: { id: 'u1' } });
		expect((await production.verify(body, headers)).environment).toBe('production');
		expect(mock.state.previewKeyFetches).toBe(0);
	});

	it('refuses an event of the other kind like a wrong signature', async () => {
		// Signed with the right key, but for the other kind.
		const atProduction = await mock.webhook('payment.paid', { payment: { id: 'pay_1' } }, { environment: 'preview', signer: 'production' });
		await refused(verifierOf({ environment: 'production' }).verify(atProduction.body, atProduction.headers), /environment mismatch/);
		const toPreview = await mock.webhook('payment.paid', { payment: { id: 'pay_1' } }, { environment: 'production', signer: 'preview' });
		await refused(verifierOf(atPreview).verify(toPreview.body, toPreview.headers), /environment mismatch/);
		const handle = ox.webhooks.handler({ 'payment.paid': vi.fn() });
		const request = new Request(`${APP}/webhooks/oxarium`, { method: 'POST', headers: atProduction.headers, body: atProduction.body });
		expect((await handle(request)).status).toBe(400);
	});

	it("refuses the same body signed with the other kind's key", async () => {
		for (const keyId of [undefined, null]) {
			const previewSigned = await mock.webhook('user.created', { user: { id: 'u1' } }, { signer: 'preview', keyId });
			await refused(verifierOf({ environment: 'production' }).verify(previewSigned.body, previewSigned.headers), /signature mismatch/);
			const productionSigned = await mock.webhook('user.created', { user: { id: 'u1' } }, { environment: 'preview', signer: 'production', keyId });
			await refused(verifierOf(atPreview).verify(productionSigned.body, productionSigned.headers), /signature mismatch/);
		}
	});

	it('needs keys, or the address to read them from', async () => {
		const { body, headers } = await mock.webhook('user.updated', { user: { id: 'u1' } });
		await expect(verifierOf({ apiUrl: undefined, environment: 'production' }).verify(body, headers)).rejects.toMatchObject({
			code: 'configuration',
			message: /apiUrl/
		});
	});

	it('needs the kind outside Oxarium, and a known one', async () => {
		const { body, headers } = await mock.webhook('user.updated', { user: { id: 'u1' } });
		await expect(verifierOf({ env: {} }).verify(body, headers)).rejects.toMatchObject({ code: 'configuration' });
		await expect(verifierOf({ env: { OXARIUM_ENVIRONMENT_KIND: 'staging' } }).verify(body, headers)).rejects.toMatchObject({
			code: 'configuration',
			message: /unknown environment kind/
		});
		expect(mock.state.webhookKeyFetches + mock.state.previewKeyFetches).toBe(0);
	});
});

describe('webhook route handler', () => {
	const post = (delivery: { body: string; headers: Record<string, string> }) =>
		new Request(`${APP}/webhooks/oxarium`, { method: 'POST', headers: delivery.headers, body: delivery.body });

	it('calls the handler of the type once, however often the event is delivered', async () => {
		const paid = vi.fn();
		const any = vi.fn();
		const handle = ox.webhooks.handler({ 'payment.paid': paid, '*': any });
		const delivery = await mock.webhook('payment.paid', { payment: { id: 'pay_1' } });
		expect((await handle(post(delivery))).status).toBe(200);
		// Redelivered later with a new timestamp and signature: same event id.
		mock.advance(3600);
		const again = await mock.webhook('payment.paid', { payment: { id: 'pay_1' } }, { id: delivery.event.id });
		expect((await handle(post(again))).status).toBe(200);
		expect(paid).toHaveBeenCalledTimes(1);
		expect(paid.mock.calls[0]![0]).toMatchObject({ type: 'payment.paid', data: { payment: { id: 'pay_1' } } });
		expect((await handle(post(await mock.webhook('user.banned', { user: { id: 'u1' } })))).status).toBe(200);
		expect(any).toHaveBeenCalledTimes(1);
	});

	it('answers 400 to anything unsigned and never calls a handler for it', async () => {
		const called = vi.fn();
		const handle = ox.webhooks.handler({ '*': called });
		const delivery = await mock.webhook('payment.paid', { payment: { id: 'pay_1' } });
		expect((await handle(post({ ...delivery, body: delivery.body.replace('pay_1', 'pay_2') }))).status).toBe(400);
		expect((await handle(new Request(`${APP}/webhooks/oxarium`, { method: 'POST', body: '{}' }))).status).toBe(400);
		expect((await handle(new Request(`${APP}/webhooks/oxarium`))).status).toBe(405);
		expect(called).not.toHaveBeenCalled();
	});

	it('a handler that throws gets the event again; two deliveries at once run it once', async () => {
		let attempts = 0;
		const handle = ox.webhooks.handler({
			'user.deleted': async () => {
				attempts++;
				if (attempts === 1) throw new Error('database down');
			}
		});
		const delivery = await mock.webhook('user.deleted', { user: { id: 'u1' } });
		expect((await handle(post(delivery))).status).toBe(500);
		expect((await handle(post(delivery))).status).toBe(200);
		expect(attempts).toBe(2);

		let running = 0;
		const slow = ox.webhooks.handler({ 'user.created': async () => void (running++, await new Promise((r) => setTimeout(r, 20))) });
		const twice = await mock.webhook('user.created', { user: { id: 'u2' } });
		const answers = await Promise.all([slow(post(twice)), slow(post(twice))]);
		expect(answers.map((r) => r.status)).toEqual([200, 200]);
		expect(running).toBe(1);
	});

	it('asks for a retry when the keys cannot be fetched', async () => {
		mock.state.down = true;
		const handle = ox.webhooks.handler({});
		const delivery = await mock.webhook('user.created', { user: { id: 'u1' } });
		const response = await handle(post(delivery));
		expect(response.status).toBe(503);
		expect(response.headers.get('retry-after')).toBe('30');
	});

	it('the memory store forgets the oldest ids beyond its limit', () => {
		const store = memoryEventStore(2);
		for (const id of ['a', 'b', 'c']) void store.add(id);
		expect([store.has('a'), store.has('b'), store.has('c')]).toEqual([false, true, true]);
	});
});
