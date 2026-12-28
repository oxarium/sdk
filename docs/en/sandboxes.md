# Run code that your users' agent wrote

Your app has an agent that writes a script, and something has to run it. A sandbox is a container
made for that: it has none of your app's variables, reaches neither your database nor your other
services, and is gone afterwards. Before you start: an admin lets the project's own code start
sandboxes (project settings → Sandboxes), and you deploy the app once more.

## 1. Files in, a command, files out

```js
import { createSandboxes } from '@oxarium/sdk/sandboxes';

const sandboxes = createSandboxes(); // with sign-in: `ox.sandboxes`, it is the same

app.post('/api/ask', async (c) => {
  const { question, csv } = await c.req.json();
  const result = await sandboxes.run({
    files: { 'main.py': await writeScript(question), 'data.csv': csv },
    command: ['python', 'main.py'],
    collect: ['out/*'],
    timeoutS: 30,
  });
  return c.json({ answer: result.stdout, errors: result.stderr, exitCode: result.exitCode });
});
```

One call makes the sandbox, writes the files, runs the command, brings back what `collect` names,
and ends it. A script that fails is no error of the call: `exitCode` says so. It is `null` when the
command did not come to its end, and `problem` says why: `timed_out`, `out_of_memory`, …

Without `image` it is Debian with Python, Node, git, curl and ripgrep. Any public image for
`linux/amd64` works: `image: 'python:3.14-slim'`.

## 2. Hand a file on

```js
const chart = result.files.find((file) => file.path === 'out/chart.png');
if (chart?.content) return new Response(chart.content, { headers: { 'content-type': 'image/png' } });
```

`text` has the content of a text file, `content` the bytes of any. Whatever comes out was written by
code that nobody has read. Show text as text, and choose the content type yourself: a page of HTML
that you serve under your own address can act as the person who looks at it.

## 3. Let it install something

```js
await sandboxes.run({
  files: { 'main.py': code },
  command: ['sh', '-c', 'pip install -q pandas && python main.py'],
  internet: true,
  timeoutS: 120,
});
```

No shell reads `command`; ask for one as above when you need it. The internet is off unless you say
so, because code that reaches it can send away what you gave it. An image that has the packages
already is faster and needs no internet.

## 4. Show a page that the agent has built

```js
const box = await sandboxes.create({ timeoutS: 1800, labels: { user: user.id } });
await box.write('index.html', html);
await box.start(['python', '-m', 'http.server', '5173']);
const url = await box.url(5173); // open it, or show it in an iframe
```

This one lives until its time is over, or until `box.end()`. Keep `box.id` with the conversation:
`sandboxes.get(id)` goes on with it in the next request. `url` has a key in it, so only people whom
you give it to can open the page. Next.js and webpack refuse names that they do not know:
`box.url(3000, { asLocalhost: true })`.

## Things you will want next

- **Sizes:** `memoryMb` (512, less on a small server), `cpus` (1), `diskMb` (1024), and how long:
  `timeoutS`. All sandboxes share a part of the server's memory, 382 MB on a server with 2 GB and
  837 MB on one with 4 GB, so ask for what the code needs.
- **More commands in the same place:** `box.run(['npm', 'test'])`, or `keepS: 300` in the first call
  and then `sandboxes.get(result.sandboxId)`.
- **When the user leaves:** pass `signal: c.req.raw.signal`, and the command ends with their request.
- **What runs now:** `await sandboxes.list({ label: 'user:42', state: 'running' })`.

## Errors worth handling

| `error.code` | Meaning |
| --- | --- |
| `no_room` | All that sandboxes may have is taken. `error.retryAfter` says when one ends, if that would help. |
| `rate_limited` | Too many at once; wait for `error.retryAfter` seconds. |
| `validation_failed` | Nothing has run; `error.errors` names the field, for example an `image` that does not exist. |
| `sandbox_ended` | Its time is over, or something in it took more memory than it had. Make another one. |
| `forbidden` | Nobody has switched them on for the project's own code yet. |
| `not_supported` | This server cannot run them. |
