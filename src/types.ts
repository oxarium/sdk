/** A user of the project, as the server API answers it. */
export interface UserRecord {
	id: string;
	email: string;
	email_verified: boolean;
	name: string | null;
	picture: string | null;
	status?: 'active' | 'banned';
	attributes: Record<string, unknown>;
}

export type UserRef = string | { id: string };
export const userId = (user: UserRef): string => (typeof user === 'string' ? user : user.id);

export type PaymentStatus =
	| 'pending'
	| 'awaiting_review'
	| 'paid'
	| 'failed'
	| 'expired'
	| 'refunded'
	| 'partially_refunded';

export interface Payment {
	id: string;
	reference: string;
	status: PaymentStatus;
	mode: 'test' | 'live';
	/** Whole number of the currency's minor unit. Never a float. */
	amount: number;
	refunded_amount: number;
	currency: string;
	method: string | null;
	product_id: string;
	product_name: string;
	kind: 'one_time' | 'subscription' | 'top_up';
	user_id: string | null;
	customer_email: string | null;
	receipt_number: string | null;
	created_at: string;
	expires_at: string;
	paid_at: string | null;
	metadata?: Record<string, unknown>;
	[field: string]: unknown;
}

export interface Checkout {
	/** Where to send the payer. Valid until `expiresAt`. */
	url: string;
	expiresAt: string | undefined;
	paymentId: string | undefined;
	payment: Payment | undefined;
}

export interface Entitlement {
	entitlement: string;
	/** `null`: forever. */
	expires_at: string | null;
	source: 'payment' | 'subscription' | 'manual';
	source_id?: string | null;
}

export interface Subscription {
	id: string;
	status: 'active' | 'ending' | 'expired' | 'canceled';
	user_id: string;
	product_id: string;
	product_name: string;
	amount: number;
	currency: string;
	interval: 'month' | 'year';
	started_at: string;
	current_period_end: string;
	canceled_at: string | null;
	[field: string]: unknown;
}

export interface LedgerEntry {
	id: string;
	ledger: string;
	user_id: string;
	direction: 'credit' | 'debit';
	/** Integer of the ledger's smallest step. */
	amount: number;
	balance_after: number;
	/**
	 * `reason`, `reference`, `payment_id`, `project_id` and `actor` are `null` for an entry that
	 * your project did not make (another project, a payment there, an admin).
	 */
	reason: string | null;
	reference: string | null;
	payment_id: string | null;
	/** The project that made the entry. */
	project_id: string | null;
	/** `project backend`, `payment`, or an admin's display name. */
	actor: string | null;
	/** `true` when this idempotency key had already been applied: nothing moved this time. */
	replayed: boolean;
	created_at: string;
	[field: string]: unknown;
}

export type WebhookEventType =
	| 'user.created'
	| 'user.updated'
	| 'user.deleted'
	| 'user.banned'
	| 'user.unbanned'
	| 'user.disconnected'
	| 'payment.paid'
	| 'payment.failed'
	| 'payment.expired'
	| 'payment.refunded'
	| 'subscription.started'
	| 'subscription.renewed'
	| 'subscription.ending'
	| 'subscription.expired'
	| 'subscription.canceled'
	| 'ledger.credited'
	| 'ledger.debited';

export interface WebhookEvent<Type extends string = WebhookEventType | (string & {})> {
	id: string;
	type: Type;
	created_at: string;
	workspace_id: string;
	project_id: string;
	environment: string;
	data: Record<string, unknown> & {
		user?: Partial<UserRecord> & { id: string };
		payment?: Payment;
		subscription?: Subscription;
		entry?: LedgerEntry;
	};
}
