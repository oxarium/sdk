import { describe, expect, it } from 'vitest';
import { oxarium, OxariumError } from '../src/index.js';
import { createSandboxes } from '../src/sandboxes.js';
import { API_URL, OPTIONS, PREVIEW_URL, SECRET_KEY } from './mock.js';

const BOX = '0193b5e0-7c1a-7d2e-9f00-0000000000c1';
const PNG = 'iVBORw0KGgo=';

interface Call {
	line: string;
	headers: Headers;
	body: unknown;
}

/** An API that gives these answers in turn. */
function scripted(...answers: (Response | ((init: RequestInit) => Promise<Response>))[]) {
	const calls: Call[] = [];
	const fetch = (async (input: string, init: RequestInit) => {
		const headers = new Headers(init.headers);
		const body = init.body;
		calls.push({
			line: `${init.method} ${input.replace(API_URL, '').replace(BOX, 'BOX')}`,
			headers,
			body: typeof body === 'string' ? JSON.parse(body) : body
		});
		const answer = answers.shift();
		if (!answer) throw new Error(`nobody answers ${input}`);
		return typeof answer === 'function' ? answer(init) : answer;
	}) as typeof globalThis.fetch;
	return { calls, sandboxes: createSandboxes({ apiUrl: API_URL, secretKey: SECRET_KEY, env: {}, fetch }) };
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string, detail: string) => json({ status, code, detail }, status);
const bytes = (content: string) => new Response(content, { headers: { 'content-type': 'application/octet-stream' } });
const nothing = () => new Response(null, { status: 204 });
const raw = (more: object = {}) => ({
	sandbox_id: BOX, ends_at: null, exit_code: 0, problem: null, detail: null, disk_full: false,
	stdout: '', stderr: '', truncated: false, files: [], files_truncated: false, ...more
});
const record = (state: string, more: object = {}) => ({ id: BOX, image: 'node:24-slim', state, end: null, detail: null, ...more });

describe('one call', () => {
	it('takes files in, runs a command and brings files out', async () => {
		const answer = raw({
			exit_code: 3,
			stdout: 'drawn\n',
			files: [
				{ path: 'a.png', bytes: 8, text: null, base64: PNG, left_out: null },
				{ path: 'b.csv', bytes: 3, text: 'é', base64: null, left_out: null },
				{ path: 'big.bin', bytes: 9e6, text: null, base64: null, left_out: 'too_large' }
			]
		});
		// The API sends blanks while the command runs.
		const api = scripted(new Response(`   \n${JSON.stringify(answer)}`));
		const result = await api.sandboxes.run({
			image: 'python:3.14-slim',
			files: { 'main.py': 'plot()', 'in.bin': new Uint8Array([0, 255]), 'zero.txt': 'a\0b' },
			command: ['python', 'main.py'],
			collect: ['*'],
			env: { A: 'b' },
			memoryMb: 256,
			internet: true,
			timeoutS: 30
		});
		expect(result).toMatchObject({ exitCode: 3, problem: null, stdout: 'drawn\n', sandboxId: BOX, endsAt: null });
		expect([...result.files[0]!.content!.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
		expect(result.files[0]!.text).toBeNull();
		expect(new TextDecoder().decode(result.files[1]!.content!)).toBe('é');
		expect(result.files[2]).toMatchObject({ bytes: 9e6, content: null });
		expect(api.calls[0]!.line).toBe('POST /v1/sandboxes/run');
		expect(api.calls[0]!.headers.get('authorization')).toBe(`Bearer ${SECRET_KEY}`);
		expect(api.calls[0]!.body).toEqual({
			image: 'python:3.14-slim',
			memory_mb: 256,
			internet: true,
			command: ['python', 'main.py'],
			files: { 'main.py': 'plot()', 'in.bin': { base64: 'AP8=' }, 'zero.txt': { base64: 'YQBi' } },
			collect: ['*'],
			env: { A: 'b' },
			timeout_s: 30
		});
	});

	it('says what became of it', async () => {
		const api = scripted(
			json(raw({ exit_code: null, problem: 'timed_out' })),
			problem(409, 'no_room', 'No room now.'),
			new Response('   {"sandbox_id":')
		);
		expect(await api.sandboxes.run({ command: ['sleep', '99'] })).toMatchObject({ exitCode: null, problem: 'timed_out' });
		await expect(api.sandboxes.run({ command: ['a'] })).rejects.toMatchObject({ code: 'no_room', status: 409 });
		await expect(api.sandboxes.run({ command: ['a'] })).rejects.toMatchObject({ code: 'network', message: expect.stringContaining('broke off') });
	});

	it('hangs up when the caller does', async () => {
		const stop = new AbortController();
		const api = scripted((init) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))));
		const running = api.sandboxes.run({ command: ['sleep', '99'], signal: stop.signal });
		stop.abort(new Error('the user left'));
		await expect(running).rejects.toThrow('the user left');
	});
});

describe('one that stays', () => {
	it('is there when it runs, and goes on from command to command', async () => {
		const command = { id: 'c1', state: 'running', exit_code: null, problem: null, stdout: '', stderr: '', truncated: false, disk_full: false };
		const port = { port: 5173, url: 'https://sbx-1.apps.example.test/?key=k', address: 'https://sbx-1.apps.example.test', key: 'k' };
		const api = scripted(
			json(record('starting'), 201), json(record('running')),
			json(raw({ ends_at: '2026-12-28T14:15:00Z' })),
			json(command, 201), json({ ...command, stdout: 'ready\n' }), json(port), json(port),
			json(record('running')), nothing(), nothing()
		);
		const box = await api.sandboxes.create({ timeoutS: 900, labels: { user: '42' }, image: 'node:24-slim' });
		expect(box.id).toBe(BOX);
		expect((await box.run(['npm', 'ci'])).endsAt).toBe('2026-12-28T14:15:00Z');
		const server = await box.start(['npm', 'run', 'dev'], { env: { PORT: '5173' } });
		expect((await box.command(server.id)).stdout).toBe('ready\n');
		expect(await box.url(5173)).toBe(port.url);
		expect(await box.port(5173, { asLocalhost: true })).toEqual({ url: port.url, address: port.address, key: 'k' });
		await box.extend(600);
		await box.stop(server.id);
		await box.end();
		expect(api.calls.map((call) => call.line)).toEqual([
			'POST /v1/sandboxes',
			'GET /v1/sandboxes/BOX',
			'POST /v1/sandboxes/run',
			'POST /v1/sandboxes/BOX/commands',
			'GET /v1/sandboxes/BOX/commands/c1',
			'POST /v1/sandboxes/BOX/ports',
			'POST /v1/sandboxes/BOX/ports',
			'POST /v1/sandboxes/BOX/extend',
			'DELETE /v1/sandboxes/BOX/commands/c1',
			'DELETE /v1/sandboxes/BOX'
		]);
		expect(api.calls[0]!.body).toEqual({ image: 'node:24-slim', labels: { user: '42' }, timeout_s: 900 });
		expect(api.calls[2]!.body).toEqual({ sandbox_id: BOX, command: ['npm', 'ci'] });
		expect(api.calls[3]!.body).toEqual({ command: ['npm', 'run', 'dev'], env: { PORT: '5173' }, detach: true });
		expect(api.calls[6]!.body).toEqual({ port: 5173, as_localhost: true });
	});

	it('waits for the certificate of the first address, and not for one that comes much later', async () => {
		const later = (wait: string) => {
			const answer = problem(409, 'no_address', 'Its certificate is made.');
			answer.headers.set('retry-after', wait);
			return answer;
		};
		const address = { url: 'https://sbx-1.apps.example.com/?key=k', address: 'https://sbx-1.apps.example.com', key: 'k' };
		const api = scripted(later('1'), json({ port: 3000, ...address }), later('900'), problem(409, 'no_address', 'None is left.'));
		const box = api.sandboxes.get(BOX);
		expect(await box.url(3000)).toBe(address.url);
		await expect(box.url(3001)).rejects.toMatchObject({ code: 'no_address', retryAfter: 900 });
		await expect(box.url(3002)).rejects.toMatchObject({ message: 'None is left.' });
		expect(api.calls).toHaveLength(4);
	});

	it('says why it did not start', async () => {
		const api = scripted(json(record('ended', { end: 'failed', detail: 'There is no such image.' }), 201));
		await expect(api.sandboxes.create({ image: 'nope' })).rejects.toMatchObject({ code: 'sandbox_failed', message: 'There is no such image.' });
	});

	it('has files and folders', async () => {
		const folder = { path: 'out', entries: [{ name: 'a.txt', kind: 'file', bytes: 2, modified_at: null }], truncated: false };
		const refused = (code: string) => json({ status: 422, code: 'validation_failed', errors: [{ field: 'path', code }] }, 422);
		const api = scripted(
			nothing(), bytes('hi'), json(folder), json(folder), bytes('hi'), nothing(),
			refused('not_found'), refused('not_found'), refused('not_allowed'), refused('not_a_file')
		);
		const box = api.sandboxes.get(BOX);
		await box.write('out/a b.txt', 'hi');
		expect(new TextDecoder().decode((await box.read('out/a b.txt'))!)).toBe('hi');
		expect((await box.list('out'))!.entries[0]!.name).toBe('a.txt');
		await expect(box.read('out')).rejects.toMatchObject({ code: 'not_a_file' });
		await expect(box.list('a.txt')).rejects.toMatchObject({ code: 'not_a_folder' });
		await box.remove('out');
		expect(await box.read('gone.txt')).toBeNull();
		expect(await box.list('gone')).toBeNull();
		await expect(box.read('/root/secret')).rejects.toMatchObject({ code: 'validation_failed', errors: [{ code: 'not_allowed' }] });
		await expect(box.write('/dev/x', new Uint8Array(1))).rejects.toBeInstanceOf(OxariumError);
		expect(api.calls[0]).toMatchObject({ line: 'PUT /v1/sandboxes/BOX/files?path=out%2Fa+b.txt', body: new TextEncoder().encode('hi') });
		expect(api.calls[0]!.headers.get('content-type')).toBe('application/octet-stream');
	});

	it('lists what the app has made', async () => {
		const api = scripted(json({ data: [record('running')], next_cursor: null }));
		expect((await api.sandboxes.list({ label: 'user:42', state: 'running' })).data[0]!.id).toBe(BOX);
		expect(api.calls[0]!.line).toBe('GET /v1/sandboxes?label=user%3A42&state=running');
	});
});

describe('where it asks', () => {
	it('needs the address and the key, and nothing of the sign-in', async () => {
		const asked: string[] = [];
		const fetch = (async (input: string) => (asked.push(input), json(raw()))) as unknown as typeof globalThis.fetch;
		const env = { OXARIUM_API_URL: PREVIEW_URL, OXARIUM_SECRET_KEY: SECRET_KEY };
		await createSandboxes({ env, fetch }).run({ command: ['true'] });
		await oxarium({ ...OPTIONS, fetch }).sandboxes.run({ command: ['true'] });
		expect(asked).toEqual([`${PREVIEW_URL}/v1/sandboxes/run`, `${API_URL}/v1/sandboxes/run`]);
		expect(() => createSandboxes({ env: {} })).toThrow(/OXARIUM_API_URL is not set.*sandboxes/);
		await expect(createSandboxes({ apiUrl: API_URL, env: {}, fetch }).run({ command: ['true'] })).rejects.toMatchObject({ code: 'configuration' });
	});
});
