import { type OxariumOptions, resolveCaller } from './config.js';
import { base64, fromBase64, utf8 } from './encoding.js';
import { isOxariumError, OxariumError } from './errors.js';
import { api, call, type Caller, type Page, segment } from './http.js';

/** Why a command has no exit code. */
export type SandboxProblem =
	| 'not_found'
	| 'not_started'
	| 'timed_out'
	| 'out_of_memory'
	| 'too_many_processes'
	| 'container_ended'
	| 'unknown_end'
	| (string & {});

export interface CommandOptions {
	/** Path to content, written before the command starts. 100 files and 6 MB in one call. */
	files?: Record<string, string | Uint8Array>;
	/** Which files come back: `*` and `?` within a name, `**` over folders. 1 MB each, 8 MB together. */
	collect?: string[];
	/** What the command may know. It gets nothing of the project by itself. */
	env?: Record<string, string>;
	/** Text, 64 KB at most. */
	stdin?: string;
	/** Where the command and all paths begin. Default `/work`. */
	folder?: string;
	/** The command's own time, 1 to 600. Default 60. Loading the image comes on top of it. */
	timeoutS?: number;
	/** How long the sandbox goes on living afterwards. */
	keepS?: number;
	/** Hangs up, and that ends the command. */
	signal?: AbortSignal;
}

/** What only a new sandbox takes. */
export interface SandboxOptions {
	/** Any public image for linux/amd64. Default: Debian with Python, Node, git, curl and ripgrep. */
	image?: string;
	/** Default 512. */
	memoryMb?: number;
	/** Default 1. */
	cpus?: number;
	/** Default 1024. */
	diskMb?: number;
	/** Whether it reaches the internet. Never the project. Off for `run`, on for `create` when nothing is said. */
	internet?: boolean;
	/** For finding it again. */
	labels?: Record<string, string>;
}

export interface CreateOptions extends SandboxOptions {
	/** How long it lives, from the moment it runs. Default 900, at most 86,400. */
	timeoutS?: number;
	env?: Record<string, string>;
	folder?: string;
}

export interface SandboxFile {
	path: string;
	bytes: number;
	/** The content when it is text. */
	text: string | null;
	/** The content in any case; `null` when it was too large to come along. */
	content: Uint8Array<ArrayBuffer> | null;
}

export interface RunResult {
	/** 128 + n when signal n ended it; `null` with a `problem`. */
	exitCode: number | null;
	problem: SandboxProblem | null;
	/** A sentence about `problem`. */
	detail: string | null;
	/** The last 64 KB. */
	stdout: string;
	stderr: string;
	truncated: boolean;
	diskFull: boolean;
	files: SandboxFile[];
	/** There were more than 100. */
	filesTruncated: boolean;
	sandboxId: string;
	/** `null` when the sandbox has ended. */
	endsAt: string | null;
}

/** A command that runs on by itself, and what it has printed so far. */
export interface StartedCommand {
	id: string;
	state: 'waiting' | 'running' | 'ended' | 'failed';
	exitCode: number | null;
	problem: SandboxProblem | null;
	stdout: string;
	stderr: string;
	truncated: boolean;
	diskFull: boolean;
}

/** As the API has it. */
export interface SandboxRecord {
	id: string;
	image: string;
	state: 'starting' | 'running' | 'ended';
	/** Why it has ended. */
	end: string | null;
	detail: string | null;
	memory_mb: number;
	cpus: number;
	disk_mb: number;
	internet: boolean;
	labels: Record<string, string>;
	created_at: string;
	started_at: string | null;
	ends_at: string | null;
	ended_at: string | null;
}

export interface FolderEntry {
	name: string;
	kind: 'file' | 'folder' | 'link' | 'other';
	bytes: number | null;
	modified_at: string | null;
}

/** An address for a program: the key goes into the header `x-oxarium-sandbox-key`. */
export interface SandboxPort {
	/** With the key in it, for a person or a frame. Whoever has it can open the page. */
	url: string;
	address: string;
	key: string;
}

/** One that lives until its time is over, or until `end()`. */
export interface Sandbox {
	readonly id: string;
	/** Runs a command to its end. */
	run(command: string[], options?: CommandOptions): Promise<RunResult>;
	/** Starts a command that runs on, a web server for example. Without `timeoutS` as long as the sandbox lives. */
	start(command: string[], options?: { env?: Record<string, string>; folder?: string; timeoutS?: number }): Promise<StartedCommand>;
	/** How a started command is doing. */
	command(id: string): Promise<StartedCommand>;
	stop(commandId: string): Promise<void>;
	/** Writes one file, 100 MB at most. Folders on the way are made. */
	write(path: string, content: string | Uint8Array): Promise<void>;
	/** `null` when nothing is there. */
	read(path: string): Promise<Uint8Array<ArrayBuffer> | null>;
	/** What is in a folder, 1,000 entries at most. `null` when nothing is there. */
	list(path?: string): Promise<{ entries: FolderEntry[]; truncated: boolean } | null>;
	remove(path: string): Promise<void>;
	/**
	 * An address to open in a browser. The first one of a server may take a minute, until its certificate is there.
	 * `asLocalhost`: for Next.js and webpack, whose development servers refuse other names.
	 */
	url(port: number, options?: { asLocalhost?: boolean }): Promise<string>;
	port(port: number, options?: { asLocalhost?: boolean }): Promise<SandboxPort>;
	/** Lets it live for so long from now on, 24 hours after its start at most. */
	extend(timeoutS: number): Promise<SandboxRecord>;
	info(): Promise<SandboxRecord>;
	end(): Promise<void>;
}

export interface Sandboxes {
	/** One call: files in, a command, files out. The sandbox ends with it unless `keepS` is there. */
	run(request: { command: string[] } & CommandOptions & SandboxOptions): Promise<RunResult>;
	/** Makes one that stays, and waits until it runs. */
	create(options?: CreateOptions): Promise<Sandbox>;
	/** One that is there, by its id. Asks nobody. */
	get(id: string): Sandbox;
	/** Those that the app has made: the ones that live and the ones of the last seven days. */
	list(filter?: { label?: string; state?: SandboxRecord['state']; cursor?: string }): Promise<Page<SandboxRecord>>;
}

/** An image may take ten minutes to load. After that the server gives up by itself. */
const STARTING_MS = 11 * 60_000;
const PAUSE_MS = 500;
/** So long an address is asked for again, as often as the API says that its certificate is about to be there. */
const CERTIFICATE_MS = 120_000;
const ABOUT_TO_S = 30;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface RawRun {
	sandbox_id: string;
	ends_at: string | null;
	exit_code: number | null;
	problem: string | null;
	detail: string | null;
	disk_full: boolean;
	stdout: string;
	stderr: string;
	truncated: boolean;
	files: { path: string; bytes: number; text: string | null; base64: string | null }[];
	files_truncated: boolean;
}

interface RawCommand {
	id: string;
	state: StartedCommand['state'];
	exit_code: number | null;
	problem: string | null;
	disk_full: boolean;
	stdout: string;
	stderr: string;
	truncated: boolean;
}

/** Text as text, everything else as base64: a string with a lone surrogate or a zero byte is no text for the API. */
const encoded = (content: string | Uint8Array): string | { base64: string } =>
	typeof content === 'string' && !content.includes('\0') ? content : { base64: base64(typeof content === 'string' ? utf8(content) : content) };

const sizes = (options: SandboxOptions) => ({
	image: options.image,
	memory_mb: options.memoryMb,
	cpus: options.cpus,
	disk_mb: options.diskMb,
	internet: options.internet,
	labels: options.labels
});

const started = (raw: RawCommand): StartedCommand => ({
	id: raw.id,
	state: raw.state,
	exitCode: raw.exit_code,
	problem: raw.problem,
	stdout: raw.stdout,
	stderr: raw.stderr,
	truncated: raw.truncated,
	diskFull: raw.disk_full
});

/**
 * Sandboxes alone, for an app that signs nobody in. Reads `OXARIUM_API_URL` and `OXARIUM_SECRET_KEY` unless given; an
 * admin switches them on for the project's own code.
 */
export function createSandboxes(options: Pick<OxariumOptions, 'apiUrl' | 'secretKey' | 'env' | 'fetch'> = {}): Sandboxes {
	return sandboxesOf(resolveCaller(options, "sandboxes for the app's own code are"));
}

export function sandboxesOf(caller: Caller): Sandboxes {
	async function run(command: string[], options: CommandOptions, where: Record<string, unknown>): Promise<RunResult> {
		const files = options.files && Object.fromEntries(Object.entries(options.files).map(([path, content]) => [path, encoded(content)]));
		const raw = await api<RawRun>(caller, 'POST', '/v1/sandboxes/run', {
			signal: options.signal,
			body: {
				...where,
				command,
				files,
				collect: options.collect,
				env: options.env,
				stdin: options.stdin,
				folder: options.folder,
				timeout_s: options.timeoutS,
				keep_s: options.keepS
			}
		});
		return {
			exitCode: raw.exit_code,
			problem: raw.problem,
			detail: raw.detail,
			stdout: raw.stdout,
			stderr: raw.stderr,
			truncated: raw.truncated,
			diskFull: raw.disk_full,
			files: raw.files.map(({ path, bytes, text, base64: coded }) => ({
				path,
				bytes,
				text,
				content: text !== null ? utf8(text) : coded !== null ? fromBase64(coded) : null
			})),
			filesTruncated: raw.files_truncated,
			sandboxId: raw.sandbox_id,
			endsAt: raw.ends_at
		};
	}

	function handle(id: string): Sandbox {
		const path = `/v1/sandboxes/${segment(id)}`;
		const file = (method: string, name: string, body?: Uint8Array<ArrayBuffer>) =>
			call(caller, method, `${path}/files`, {
				query: { path: name },
				bytes: body,
				headers: { accept: 'application/octet-stream, application/json' }
			});
		/** One that may not be there: the API names the path then, and the sandbox is well. */
		async function look(name: string): Promise<Response | null> {
			try {
				return await file('GET', name);
			} catch (error) {
				if (isOxariumError(error, 'validation_failed') && error.errors.some((e) => e.field === 'path' && e.code === 'not_found')) return null;
				throw error;
			}
		}
		const port: Sandbox['port'] = async (number, options = {}) => {
			for (const until = Date.now() + CERTIFICATE_MS; ; ) {
				try {
					const { url, address, key } = await api<SandboxPort>(caller, 'POST', `${path}/ports`, {
						body: { port: number, as_localhost: options.asLocalhost }
					});
					return { url, address, key };
				} catch (error) {
					const wait = isOxariumError(error, 'no_address') && Date.now() < until ? error.retryAfter : undefined;
					if (!wait || wait > ABOUT_TO_S) throw error;
					await pause(wait * 1000);
				}
			}
		};
		return {
			id,
			run: (command, options = {}) => run(command, options, { sandbox_id: id }),
			start: async (command, options = {}) =>
				started(
					await api(caller, 'POST', `${path}/commands`, {
						body: { command, env: options.env, folder: options.folder, timeout_s: options.timeoutS, detach: true }
					})
				),
			command: async (commandId) => started(await api(caller, 'GET', `${path}/commands/${segment(commandId)}`)),
			stop: (commandId) => api(caller, 'DELETE', `${path}/commands/${segment(commandId)}`),
			async write(name, content) {
				// A copy: what a caller has may be a view of shared memory.
				await file('PUT', name, typeof content === 'string' ? utf8(content) : new Uint8Array(content));
			},
			async read(name) {
				const response = await look(name);
				if (!response) return null;
				if (response.headers.get('content-type')?.startsWith('application/json')) {
					await response.body?.cancel();
					throw new OxariumError('not_a_file', `${name} is a folder: list() says what is in it`);
				}
				return new Uint8Array(await response.arrayBuffer());
			},
			async list(name = '.') {
				const response = await look(name);
				if (!response) return null;
				if (!response.headers.get('content-type')?.startsWith('application/json')) {
					await response.body?.cancel();
					throw new OxariumError('not_a_folder', `${name} is a file: read() gives its content`);
				}
				const { entries, truncated } = (await response.json()) as { entries: FolderEntry[]; truncated: boolean };
				return { entries, truncated };
			},
			async remove(name) {
				await file('DELETE', name);
			},
			port,
			url: async (number, options) => (await port(number, options)).url,
			extend: (timeoutS) => api(caller, 'POST', `${path}/extend`, { body: { timeout_s: timeoutS } }),
			info: () => api(caller, 'GET', path),
			end: () => api(caller, 'DELETE', path)
		};
	}

	return {
		run: ({ command, ...options }) => run(command, options, sizes(options)),
		async create(options = {}) {
			let record = await api<SandboxRecord>(caller, 'POST', '/v1/sandboxes', {
				body: { ...sizes(options), timeout_s: options.timeoutS, env: options.env, folder: options.folder }
			});
			const box = handle(record.id);
			for (const until = Date.now() + STARTING_MS; record.state === 'starting' && Date.now() < until; ) {
				await pause(PAUSE_MS);
				record = await box.info();
			}
			if (record.state !== 'running') {
				throw new OxariumError('sandbox_failed', record.detail ?? 'the sandbox has not started', { problem: { sandbox: record } });
			}
			return box;
		},
		get: handle,
		list: (filter = {}) => api(caller, 'GET', '/v1/sandboxes', { query: filter })
	};
}
