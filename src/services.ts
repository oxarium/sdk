import type { Auth, RequestLike } from './auth.js';
import type { Config } from './config.js';
import { OxariumError } from './errors.js';
import { api, type Page, segment } from './http.js';
import {
	type Checkout,
	type Entitlement,
	type LedgerEntry,
	type Payment,
	type PaymentStatus,
	type Subscription,
	type UserRecord,
	type UserRef,
	userId
} from './types.js';

export interface Users {
	get(user: UserRef): Promise<UserRecord>;
	list(filter?: { email?: string; attribute?: string; value?: string; cursor?: string }): Promise<Page<UserRecord>>;
	/** Sets attribute values; `null` clears one. Validated against the definitions. */
	setAttributes(user: UserRef, attributes: Record<string, unknown>): Promise<UserRecord>;
	/** Asks the sign-in host whether a session id (`sid` of a token) is still alive. */
	verifySession(sessionId: string): Promise<{ active: boolean; user_id?: string }>;
}

export function createUsers(config: Config): Users {
	return {
		get: (user) => api(config, 'GET', `/v1/users/${segment(userId(user))}`),
		list: (filter = {}) => api(config, 'GET', '/v1/users', { query: filter }),
		setAttributes: (user, attributes) =>
			api(config, 'PATCH', `/v1/users/${segment(userId(user))}/attributes`, { body: attributes }),
		verifySession: (sessionId) => api(config, 'POST', '/v1/sessions/verify', { body: { session_id: sessionId } })
	};
}

export interface CheckoutRequest {
	/** The product's key. */
	product: string;
	/** Who pays. Without a user, `customer` buys as a guest (one-time products only). */
	user?: UserRef;
	customer?: { email: string; name?: string };
	/** For top-ups with a range: the amount, in the currency's minor unit. */
	amount?: number;
	successUrl: string;
	cancelUrl: string;
	/** Returned in webhooks. At most 2 KiB of JSON. */
	metadata?: Record<string, unknown>;
}

export interface Billing {
	createCheckout(request: CheckoutRequest): Promise<Checkout>;
	getPayment(id: string): Promise<Payment>;
	listPayments(filter?: { user?: UserRef; status?: PaymentStatus; cursor?: string }): Promise<Page<Payment>>;
	entitlements(user: UserRef): Promise<Entitlement[]>;
	subscriptions(user: UserRef): Promise<Subscription[]>;
	/**
	 * Whether the user holds the entitlement now. A "yes" is cached for 30 seconds per user, a "no"
	 * for 3: a user who just paid (through another replica, or before the grant landed) waits seconds.
	 */
	hasAccess(user: UserRef, entitlement: string): Promise<boolean>;
	/**
	 * `GET /billing/checkout?product=<key>`: creates a checkout for the signed-in user and
	 * redirects to it. The browser never sees a key.
	 */
	checkout(options?: { successUrl?: string; cancelUrl?: string }): (input: RequestLike) => Promise<Response>;
}

const ACCESS_TTL = 30_000;
/** A cached "no" is asked again after this long. */
const ACCESS_NO_TTL = 3_000;
const ACCESS_CACHE_SIZE = 5_000;

function list<T>(body: T[] | { data?: T[] }): T[] {
	return Array.isArray(body) ? body : (body.data ?? []);
}

export function createBilling(config: Config, auth: Auth): Billing {
	const access = new Map<string, { at: number; list: Promise<Entitlement[]> }>();

	const billing: Billing = {
		async createCheckout(request) {
			if (!Number.isSafeInteger(request.amount ?? 1) || (request.amount ?? 1) <= 0) {
				throw new OxariumError('validation_failed', 'amount must be a positive whole number of the minor unit');
			}
			const body = await api<{
				checkout_url?: string;
				url?: string;
				expires_at?: string;
				payment_id?: string;
				payment?: Payment;
			}>(config, 'POST', '/v1/checkouts', {
				body: {
					product: request.product,
					user_id: request.user === undefined ? undefined : userId(request.user),
					customer: request.customer,
					amount: request.amount,
					success_url: request.successUrl,
					cancel_url: request.cancelUrl,
					metadata: request.metadata
				}
			});
			const url = body.checkout_url ?? body.url;
			if (!url) throw new OxariumError('network', 'the checkout answer has no link');
			// The user is about to pay: the page they come back to asks again instead of showing what
			// hasAccess remembered from before the payment.
			if (request.user !== undefined) access.delete(userId(request.user));
			return {
				url,
				expiresAt: body.expires_at ?? body.payment?.expires_at,
				paymentId: body.payment_id ?? body.payment?.id,
				payment: body.payment
			};
		},
		getPayment: (id) => api(config, 'GET', `/v1/payments/${segment(id)}`),
		listPayments: (filter = {}) =>
			api(config, 'GET', '/v1/payments', {
				query: {
					user_id: filter.user === undefined ? undefined : userId(filter.user),
					status: filter.status,
					cursor: filter.cursor
				}
			}),
		entitlements: async (user) =>
			list(await api<Entitlement[] | { data?: Entitlement[] }>(config, 'GET', `/v1/users/${segment(userId(user))}/entitlements`)),
		subscriptions: async (user) =>
			list(await api<Subscription[] | { data?: Subscription[] }>(config, 'GET', `/v1/users/${segment(userId(user))}/subscriptions`)),

		async hasAccess(user, entitlement) {
			const id = userId(user);
			const holds = (granted: Entitlement[]) =>
				granted.some(
					(grant) =>
						grant.entitlement === entitlement &&
						(grant.expires_at === null || Date.parse(grant.expires_at) > config.now())
				);
			const cached = access.get(id);
			if (cached && config.now() - cached.at <= ACCESS_TTL) {
				const age = config.now() - cached.at;
				const yes = holds(await cached.list);
				if (yes || age <= ACCESS_NO_TTL) return yes;
			}
			const entry = { at: config.now(), list: billing.entitlements(id) };
			access.delete(id);
			access.set(id, entry);
			entry.list.catch(() => access.delete(id));
			if (access.size > ACCESS_CACHE_SIZE) access.delete(access.keys().next().value!);
			return holds(await entry.list);
		},

		checkout(options = {}) {
			return async (input) => {
				const request = input instanceof Request ? input : input.req.raw;
				// Creating a payment is not something another site may trigger with a link.
				if (request.headers.get('sec-fetch-site') === 'cross-site') return new Response(null, { status: 403 });
				const url = new URL(request.url);
				const product = url.searchParams.get('product') ?? '';
				if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(product)) return new Response(null, { status: 400 });
				let user;
				try {
					user = await auth.requireUser(input);
				} catch (error) {
					if (error instanceof OxariumError && error.response) return auth.respond(input, error.response);
					throw error;
				}
				const origin = config.appUrl ?? url.origin;
				const referer = request.headers.get('referer');
				const home = config.routes.home.startsWith('/') ? origin + config.routes.home : config.routes.home;
				const back = [origin, ...config.webOrigins].some((allowed) => referer?.startsWith(`${allowed}/`)) ? referer! : home;
				const made = await billing.createCheckout({
					product,
					user,
					successUrl: options.successUrl ?? back,
					cancelUrl: options.cancelUrl ?? back
				});
				return auth.respond(
					input,
					new Response(null, { status: 303, headers: { location: made.url, 'cache-control': 'no-store' } })
				);
			};
		}
	};
	return billing;
}

export interface LedgerMove {
	reason: string;
	/**
	 * Makes the operation safe to repeat: the same key applies once and later answers
	 * `replayed: true`. 8–100 characters, e.g. the id of the job being paid for.
	 */
	idempotencyKey: string;
	/** Free text, at most 100 characters. */
	reference?: string;
}

export interface Ledger {
	/** Every ledger the project may read, by name. Integers of the ledger's smallest step. */
	balances(user: UserRef): Promise<Record<string, number>>;
	balance(name: string, user: UserRef): Promise<number>;
	credit(name: string, user: UserRef, amount: number, move: LedgerMove): Promise<LedgerEntry>;
	/** Rejects with `insufficient_balance` (nothing moved) when the balance would pass its floor. */
	debit(name: string, user: UserRef, amount: number, move: LedgerMove): Promise<LedgerEntry>;
	entries(name: string, filter?: { user?: UserRef; cursor?: string }): Promise<Page<LedgerEntry>>;
}

export function createLedger(config: Config): Ledger {
	async function move(direction: 'credit' | 'debit', name: string, user: UserRef, amount: number, options: LedgerMove) {
		if (!Number.isSafeInteger(amount) || amount <= 0) {
			throw new OxariumError('validation_failed', 'amount must be a positive whole number');
		}
		const key = options?.idempotencyKey;
		if (typeof key !== 'string' || key.length < 8 || key.length > 100) {
			throw new OxariumError('validation_failed', 'idempotencyKey must have 8 to 100 characters');
		}
		return api<LedgerEntry>(config, 'POST', `/v1/ledgers/${segment(name)}/${direction}`, {
			headers: { 'idempotency-key': key },
			body: { user_id: userId(user), amount, reason: options.reason, reference: options.reference }
		});
	}
	const ledger: Ledger = {
		async balances(user) {
			const body = await api<
				{ ledger: string; balance: number }[] | { data?: { ledger: string; balance: number }[] } | Record<string, number>
			>(config, 'GET', `/v1/users/${segment(userId(user))}/balances`);
			const rows = Array.isArray(body) ? body : Array.isArray((body as { data?: unknown }).data) ? (body as { data: { ledger: string; balance: number }[] }).data : undefined;
			const out: Record<string, number> = Object.create(null) as Record<string, number>;
			if (rows) for (const row of rows) out[row.ledger] = row.balance;
			else for (const [name, value] of Object.entries(body)) if (typeof value === 'number') out[name] = value;
			return out;
		},
		balance: async (name, user) => (await ledger.balances(user))[name] ?? 0,
		credit: (name, user, amount, options) => move('credit', name, user, amount, options),
		debit: (name, user, amount, options) => move('debit', name, user, amount, options),
		entries: (name, filter = {}) =>
			api(config, 'GET', `/v1/ledgers/${segment(name)}/entries`, {
				query: { user_id: filter.user === undefined ? undefined : userId(filter.user), cursor: filter.cursor }
			})
	};
	return ledger;
}

export interface Analytics {
	/**
	 * Counts a custom event from the server (`^[a-z][a-z0-9_]{0,39}$`). Never throws: counting
	 * must not break the request it happens in. Resolves `false` when it was not recorded.
	 * With analytics v2, `props` (up to 30 keys like event names; a string, number or boolean
	 * each) and a payment's `revenue` are kept too; without v2 they are ignored.
	 */
	track(
		name: string,
		options?: {
			user?: UserRef;
			props?: Record<string, string | number | boolean>;
			/** In minor units (cents, or rupiah for IDR), with its ISO 4217 code. */
			revenue?: { minor: number; currency: string };
		}
	): Promise<boolean>;
}

export const EVENT_NAME = /^[a-z][a-z0-9_]{0,39}$/;

export function createAnalytics(config: Config): Analytics {
	return {
		async track(name, options = {}) {
			if (!EVENT_NAME.test(name)) return false;
			try {
				await api(config, 'POST', '/v1/events', {
					body: {
						name,
						user_id: options.user === undefined ? undefined : userId(options.user),
						props: options.props,
						revenue_minor: options.revenue?.minor,
						currency: options.revenue?.currency
					}
				});
				return true;
			} catch {
				return false;
			}
		}
	};
}
