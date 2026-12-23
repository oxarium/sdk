import { type Auth, createAuth } from './auth.js';
import { type OxariumOptions, resolveConfig } from './config.js';
import { createVerifier, type JwtClaims } from './jwt.js';
import {
	type Analytics,
	type Billing,
	createAnalytics,
	createBilling,
	createLedger,
	createUsers,
	type Ledger,
	type Users
} from './services.js';
import {
	createWebhookVerifier,
	type EventStore,
	type WebhookEvent,
	webhookHandler,
	type WebhookHandlers,
	type WebhookKey
} from './webhooks.js';
import type { RequestLike } from './auth.js';

export interface Oxarium {
	auth: Auth;
	users: Users;
	billing: Billing;
	ledger: Ledger;
	analytics: Analytics;
	webhooks: {
		/** Verifies one delivery and returns its event. `body` is the raw request body. */
		verify(body: string | Uint8Array, headers: Headers | Record<string, string | undefined>): Promise<WebhookEvent>;
		/** A route handler: verifies, skips events already handled, calls the handler of the type. */
		handler(handlers: WebhookHandlers, options?: { store?: EventStore }): (input: RequestLike) => Promise<Response>;
	};
	/** Verifies an access or ID token of this project (signature, issuer, audience, expiry). */
	verifyToken(token: string): Promise<JwtClaims>;
}

/**
 * The server-side client. Reads `OXARIUM_AUTH_ISSUER`, `OXARIUM_CLIENT_ID` and
 * `OXARIUM_SECRET_KEY` (set for every app deployed on Oxarium) unless given.
 * Create it once per process.
 */
export function oxarium(options: OxariumOptions & { webhookKeys?: WebhookKey[] } = {}): Oxarium {
	const config = resolveConfig(options);
	const verifier = createVerifier({
		issuer: config.issuer,
		audience: config.clientId,
		fetch: config.fetch,
		now: config.now
	});
	const ledger = createLedger(config);
	const auth = createAuth(config, verifier, (id) => ledger.balances(id));
	const webhooks = createWebhookVerifier({
		issuer: config.issuer,
		clientId: config.clientId,
		keys: options.webhookKeys,
		environment: options.environment,
		env: options.env,
		fetch: config.fetch,
		now: config.now
	});
	return {
		auth,
		users: createUsers(config),
		billing: createBilling(config, auth),
		ledger,
		analytics: createAnalytics(config),
		webhooks: {
			verify: (body, headers) => webhooks.verify(body, headers),
			handler(handlers, handlerOptions = {}) {
				const handle = webhookHandler(webhooks, handlers, handlerOptions.store);
				return (input) => handle(input instanceof Request ? input : input.req.raw);
			}
		},
		verifyToken: (token) => verifier.verify(token)
	};
}

export { OxariumError, isOxariumError, type ErrorCode, type FieldError } from './errors.js';
export { safeReturnTo, SESSION_COOKIE, type Auth, type HeadersLike, type LoginOptions, type RequestLike, type User } from './auth.js';
export type { OxariumOptions, Routes } from './config.js';
export type { JwtClaims } from './jwt.js';
export type { Analytics, Billing, CheckoutRequest, Ledger, LedgerMove, Users } from './services.js';
export type { Page } from './http.js';
export type {
	Checkout,
	Entitlement,
	LedgerEntry,
	Payment,
	PaymentStatus,
	Subscription,
	UserRecord,
	UserRef,
	WebhookEvent,
	WebhookEventType
} from './types.js';
export { memoryEventStore, type EnvironmentKind, type EventStore, type WebhookHandlers, type WebhookKey } from './webhooks.js';
