/** Problem codes of the API the SDK is most likely to meet; any other string is possible. */
export type ErrorCode =
	| 'validation_failed'
	| 'unauthenticated'
	| 'forbidden'
	| 'not_found'
	| 'rate_limited'
	| 'auth_not_ready'
	| 'auth_disabled'
	| 'database_unavailable'
	| 'ledger_not_enabled'
	| 'insufficient_balance'
	| 'idempotency_key_reused'
	| 'no_payment_connection'
	| 'user_required'
	| 'no_room'
	| 'no_address'
	| 'sandbox_ended'
	| 'not_supported'
	// Raised by the SDK itself:
	| 'configuration'
	| 'signed_out'
	| 'invalid_token'
	| 'invalid_state'
	| 'sign_in_failed'
	| 'invalid_signature'
	| 'sandbox_failed'
	| 'not_a_file'
	| 'not_a_folder'
	| 'network'
	| (string & {});

export interface FieldError {
	field: string;
	code: string;
	message?: string;
}

/** Every failure the SDK reports. `code` mirrors the API's problem code where there is one. */
export class OxariumError extends Error {
	override readonly name = 'OxariumError';
	readonly code: ErrorCode;
	/** HTTP status of the API answer; 0 when the failure is local. */
	readonly status: number;
	readonly errors: FieldError[];
	readonly requestId: string | undefined;
	/** For `Retry-After` answers (429, 503): seconds to wait. */
	readonly retryAfter: number | undefined;
	/** The API's whole problem document, e.g. `balance` on `insufficient_balance`. */
	readonly problem: Record<string, unknown>;
	/** For `signed_out`: the answer to give (401 for an API call, a redirect for a page). */
	response: Response | undefined;

	constructor(
		code: ErrorCode,
		message: string,
		options: {
			status?: number;
			errors?: FieldError[];
			requestId?: string;
			retryAfter?: number;
			problem?: Record<string, unknown>;
			response?: Response;
			cause?: unknown;
		} = {}
	) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.code = code;
		this.status = options.status ?? 0;
		this.errors = options.errors ?? [];
		this.requestId = options.requestId;
		this.retryAfter = options.retryAfter;
		this.problem = options.problem ?? {};
		this.response = options.response;
	}
}

export const isOxariumError = (error: unknown, code?: ErrorCode): error is OxariumError =>
	error instanceof OxariumError && (code === undefined || error.code === code);
