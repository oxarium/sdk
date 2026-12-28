import { type Auth, createAuth } from './auth.js';
import { type OxariumOptions, resolveConfig } from './config.js';
import { ACCESS_AUDIENCE, createTokenCheck, type JwtClaims } from './jwt.js';
import { type Sandboxes, sandboxesOf } from './sandboxes.js';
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
	/** Containers for code that nobody has read yet: what your users' agent wrote, for example. */
	sandboxes: Sandboxes;
	webhooks: {
		/** Verifies one delivery and returns its event. `body` is the raw request body. */
		verify(body: string | Uint8Array, headers: Headers | Record<string, string | undefined>): Promise<WebhookEvent>;
		/** A route handler: verifies, skips events already handled, calls the handler of the type. */
		handler(handlers: WebhookHandlers, options?: { store?: EventStore }): (input: RequestLike) => Promise<Response>;
	};
	/**
	 * Verifies an access token of this environment (signature, issuer, audience, expiry). An ID token is
	 * refused: it says who signed in, and gives nobody access.
	 */
	verifyToken(token: string): Promise<JwtClaims>;
}

/**
 * The server-side client. Reads `OXARIUM_API_URL`, `OXARIUM_SIGN_IN_URL`, `OXARIUM_CLIENT_ID` and
 * `OXARIUM_SECRET_KEY` (set for every app deployed on Oxarium) unless given.
 * Create it once per process.
 */
export function oxarium(options: OxariumOptions & { webhookKeys?: WebhookKey[] } = {}): Oxarium {
	const config = resolveConfig(options);
	const check = createTokenCheck({ issuer: config.issuer, fetch: config.fetch, now: config.now });
	const ledger = createLedger(config);
	const auth = createAuth(config, check, (id) => ledger.balances(id));
	const webhooks = createWebhookVerifier({
		apiUrl: config.apiUrl,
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
		sandboxes: sandboxesOf(config),
		webhooks: {
			verify: (body, headers) => webhooks.verify(body, headers),
			handler(handlers, handlerOptions = {}) {
				const handle = webhookHandler(webhooks, handlers, handlerOptions.store);
				return (input) => handle(input instanceof Request ? input : input.req.raw);
			}
		},
		verifyToken: (token) => check(token, ACCESS_AUDIENCE)
	};
}

export { OxariumError, isOxariumError, type ErrorCode, type FieldError } from './errors.js';
export { safeReturnTo, SESSION_COOKIE, type Auth, type HeadersLike, type LoginOptions, type RequestLike, type User } from './auth.js';
export type { OxariumOptions, Routes } from './config.js';
export type { JwtClaims } from './jwt.js';
export type { Analytics, Billing, CheckoutRequest, Ledger, LedgerMove, Users } from './services.js';
export type {
	CommandOptions,
	CreateOptions,
	RunResult,
	Sandbox,
	Sandboxes,
	SandboxFile,
	SandboxPort,
	SandboxProblem,
	SandboxRecord,
	StartedCommand
} from './sandboxes.js';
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
