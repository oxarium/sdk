import { fromBase64, utf8 } from './encoding.js';
import { OxariumError } from './errors.js';
import type { WebhookEvent, WebhookEventType } from './types.js';

export type { WebhookEvent, WebhookEventType } from './types.js';

export interface WebhookKey {
	/** Key id, as named by `X-Signature-Key`. */
	key_id: string;
	/** Ed25519 public key, 32 bytes, base64. */
	public_key: string;
}

/** Remembers which events were handled, so a redelivery is not handled twice. */
export interface EventStore {
	has(id: string): boolean | Promise<boolean>;
	add(id: string): void | Promise<void>;
}

/** The two kinds of environment. A preview's events are signed with a key of its own. */
export type EnvironmentKind = 'production' | 'preview';

export interface WebhookVerifierOptions {
	/**
	 * The kind of environment this app runs in; events of the other kind are refused. Default:
	 * `OXARIUM_ENVIRONMENT_KIND`, which Oxarium sets. Give it when the app runs elsewhere.
	 */
	environment?: EnvironmentKind;
	/** Where `OXARIUM_ENVIRONMENT_KIND` is read from. Default: `process.env`. */
	env?: Record<string, string | undefined>;
	/** Sign-in host of the workspace; the project's keys are read from it. */
	issuer?: string;
	clientId?: string;
	/** Pin the keys instead of fetching them (from the dashboard's Webhooks page). */
	keys?: WebhookKey[];
	fetch?: typeof fetch;
	now?: () => number;
	/** Oldest timestamp accepted, in seconds. Default and maximum 300. */
	tolerance?: number;
}

export interface WebhookVerifier {
	/**
	 * Checks the signature over `<X-Timestamp>.<raw body>` and the timestamp's age, and returns
	 * the event. `body` must be the bytes as received: a re-serialized JSON does not verify.
	 */
	verify(body: string | Uint8Array, headers: Headers | Record<string, string | undefined>): Promise<WebhookEvent>;
}

const KEYS_TTL = 10 * 60_000;
const REFETCH_INTERVAL = 60_000;
const MAX_BODY = 1_048_576;

const refuse = (reason: string) => new OxariumError('invalid_signature', `webhook refused: ${reason}`);

function header(headers: Headers | Record<string, string | undefined>, name: string): string {
	if (headers instanceof Headers) return headers.get(name) ?? '';
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === name) return value ?? '';
	}
	return '';
}

async function importKey(key: WebhookKey): Promise<CryptoKey | undefined> {
	try {
		const raw = fromBase64(key.public_key);
		if (raw.length !== 32) return undefined;
		return await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
	} catch {
		return undefined;
	}
}

export function createWebhookVerifier(options: WebhookVerifierOptions): WebhookVerifier {
	const fetcher = options.fetch ?? ((input, init) => fetch(input, init));
	const now = options.now ?? Date.now;
	const tolerance = Math.min(options.tolerance ?? 300, 300);
	const keys = new Map<string, CryptoKey>();
	let loadedAt = -Infinity;
	let pending: Promise<void> | undefined;
	const pinned = options.keys;
	const given =
		options.environment ??
		(options.env ?? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env)
			?.OXARIUM_ENVIRONMENT_KIND;
	const kind = given === 'production' || given === 'preview' ? given : undefined;

	async function load(): Promise<void> {
		let list: WebhookKey[];
		if (pinned) {
			list = pinned;
		} else {
			if (!options.issuer || !options.clientId) {
				throw new OxariumError('configuration', 'webhooks need keys, or an issuer and a client id');
			}
			try {
				const url = `${options.issuer}/.well-known/oxarium-webhook-keys/${encodeURIComponent(options.clientId)}${
					kind === 'preview' ? '/preview' : ''
				}`;
				const response = await fetcher(url, { headers: { accept: 'application/json' }, redirect: 'error' });
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const body = (await response.json()) as { keys?: WebhookKey[] } | WebhookKey[];
				list = Array.isArray(body) ? body : (body.keys ?? []);
			} catch (cause) {
				throw new OxariumError('network', 'could not fetch the webhook keys', { cause });
			}
		}
		const next = new Map<string, CryptoKey>();
		for (const key of list) {
			const imported = await importKey(key);
			if (imported && key.key_id) next.set(key.key_id, imported);
		}
		keys.clear();
		for (const [id, key] of next) keys.set(id, key);
		loadedAt = now();
	}

	const refresh = () => (pending ??= load().finally(() => (pending = undefined)));

	async function candidates(keyId: string): Promise<CryptoKey[]> {
		if (keys.size === 0 || (!pinned && now() - loadedAt > KEYS_TTL)) await refresh();
		if (!keyId) return [...keys.values()];
		let key = keys.get(keyId);
		if (!key && !pinned && now() - loadedAt >= REFETCH_INTERVAL) {
			await refresh();
			key = keys.get(keyId);
		}
		return key ? [key] : [];
	}

	return {
		async verify(body, headers) {
			// Thrown, not refused: a delivery is not at fault when the app does not know its kind.
			if (!kind) {
				throw new OxariumError(
					'configuration',
					given ? `unknown environment kind: ${given}` : 'webhooks need the environment kind (OXARIUM_ENVIRONMENT_KIND)'
				);
			}
			const raw = typeof body === 'string' ? utf8(body) : new Uint8Array(body);
			if (raw.length > MAX_BODY) throw refuse('body too large');
			const eventId = header(headers, 'x-event-id');
			const timestamp = header(headers, 'x-timestamp');
			const signature = header(headers, 'x-signature');
			if (!eventId || !signature || !/^\d{1,12}$/.test(timestamp)) throw refuse('headers missing');

			// Old (replayed) and far-future timestamps alike.
			if (Math.abs(now() / 1000 - Number(timestamp)) > tolerance) throw refuse('timestamp too old');

			let signed: Uint8Array<ArrayBuffer>;
			try {
				signed = fromBase64(signature);
			} catch {
				throw refuse('signature malformed');
			}
			if (signed.length !== 64) throw refuse('signature malformed');

			const prefix = utf8(`${timestamp}.`);
			const message = new Uint8Array(prefix.length + raw.length);
			message.set(prefix);
			message.set(raw, prefix.length);

			let valid = false;
			for (const key of await candidates(header(headers, 'x-signature-key'))) {
				if (await crypto.subtle.verify({ name: 'Ed25519' }, key, signed, message)) {
					valid = true;
					break;
				}
			}
			if (!valid) throw refuse('signature mismatch');

			let event: WebhookEvent;
			try {
				event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as WebhookEvent;
			} catch {
				throw refuse('body is not JSON');
			}
			if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw refuse('not an event');
			// The id that makes deliveries idempotent must be the signed one.
			if (event.id !== eventId) throw refuse('event id mismatch');
			// A preview's event at production, or the other way round.
			if (event.environment !== kind) throw refuse('environment mismatch');
			return event;
		}
	};
}

export type WebhookHandlers = {
	[Type in WebhookEventType]?: (event: WebhookEvent<Type>) => void | Promise<void>;
} & {
	/** Every event without a handler of its own. */
	'*'?: (event: WebhookEvent) => void | Promise<void>;
};

/** Keeps the last 10 000 event ids of this process. Use a database table across instances. */
export function memoryEventStore(limit = 10_000): EventStore {
	const seen = new Set<string>();
	return {
		has: (id) => seen.has(id),
		add(id) {
			seen.add(id);
			if (seen.size > limit) seen.delete(seen.values().next().value!);
		}
	};
}

/**
 * A route handler for the webhook endpoint: verifies, skips events already handled, calls
 * the handler for the event's type. Answers 200 when handled or skipped, 400 when the
 * request does not verify, 500 when the handler threw (the delivery is retried).
 */
export function webhookHandler(
	verifier: WebhookVerifier,
	handlers: WebhookHandlers,
	store: EventStore = memoryEventStore()
): (request: Request) => Promise<Response> {
	const running = new Map<string, Promise<void>>();
	return async (request) => {
		if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
		let event: WebhookEvent;
		try {
			event = await verifier.verify(new Uint8Array(await request.arrayBuffer()), request.headers);
		} catch (error) {
			if (error instanceof OxariumError && error.code === 'invalid_signature') {
				return new Response(null, { status: 400 });
			}
			// Keys could not be fetched: ask for a retry rather than dropping the event.
			return new Response(null, { status: 503, headers: { 'retry-after': '30' } });
		}
		try {
			if (await store.has(event.id)) return new Response(null, { status: 200 });
			// Two deliveries of one event at the same moment run the handler once.
			let run = running.get(event.id);
			if (!run) {
				const handle = (handlers as Record<string, ((e: WebhookEvent) => unknown) | undefined>)[event.type] ?? handlers['*'];
				run = (async () => {
					await handle?.(event);
					await store.add(event.id);
				})().finally(() => running.delete(event.id));
				running.set(event.id, run);
			}
			await run;
			return new Response(null, { status: 200 });
		} catch {
			return new Response(null, { status: 500 });
		}
	};
}
