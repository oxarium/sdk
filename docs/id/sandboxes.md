# Menjalankan kode yang ditulis agen pengguna Anda

Aplikasi Anda punya agen yang menulis skrip, dan skrip itu harus dijalankan di suatu tempat. Sandbox
adalah kontainer untuk itu: tidak punya satu pun variabel aplikasi Anda, tidak dapat menjangkau
database atau layanan Anda yang lain, dan hilang sesudahnya. Sebelum mulai: seorang admin mengizinkan
kode proyek menjalankan sandbox (pengaturan proyek → Sandbox), lalu deploy aplikasinya sekali lagi.

## 1. File masuk, satu perintah, file keluar

```js
import { createSandboxes } from '@oxarium/sdk/sandboxes';

const sandboxes = createSandboxes(); // dengan login: `ox.sandboxes`, isinya sama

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

Satu panggilan membuat sandbox, menulis file, menjalankan perintah, mengambil file yang disebut
`collect`, lalu mengakhirinya. Skrip yang gagal bukan error dari panggilan ini: lihat `exitCode`.
Nilainya `null` bila perintahnya tidak sampai selesai, dan `problem` menyebutkan sebabnya:
`timed_out`, `out_of_memory`, …

Tanpa `image`, isinya Debian dengan Python, Node, git, curl, dan ripgrep. Image publik apa pun untuk
`linux/amd64` bisa dipakai: `image: 'python:3.14-slim'`.

## 2. Meneruskan sebuah file

```js
const chart = result.files.find((file) => file.path === 'out/chart.png');
if (chart?.content) return new Response(chart.content, { headers: { 'content-type': 'image/png' } });
```

`text` berisi isi file teks, `content` berisi byte dari file apa pun. Semua yang keluar ditulis oleh
kode yang belum dibaca siapa pun. Tampilkan teks sebagai teks, dan tentukan sendiri content type-nya:
halaman HTML yang Anda sajikan di alamat Anda sendiri dapat bertindak atas nama orang yang membukanya.

## 3. Memasang paket dulu

```js
await sandboxes.run({
  files: { 'main.py': code },
  command: ['sh', '-c', 'pip install -q pandas && python main.py'],
  internet: true,
  timeoutS: 120,
});
```

`command` tidak dibaca oleh shell; bila perlu shell, minta seperti di atas. Internet mati kecuali Anda
menyalakannya, karena kode yang bisa menjangkau internet juga bisa mengirim keluar data yang Anda
berikan. Image yang sudah berisi paketnya lebih cepat dan tidak perlu internet.

## 4. Menampilkan halaman yang dibuat agen

```js
const box = await sandboxes.create({ timeoutS: 1800, labels: { user: user.id } });
await box.write('index.html', html);
await box.start(['python', '-m', 'http.server', '5173']);
const url = await box.url(5173); // buka, atau tampilkan di dalam iframe
```

Yang ini hidup sampai waktunya habis, atau sampai `box.end()`. Simpan `box.id` bersama percakapannya:
`sandboxes.get(id)` melanjutkannya di request berikutnya. `url` memuat sebuah kunci, jadi hanya orang
yang Anda beri alamat itu yang dapat membuka halamannya. Next.js dan webpack menolak nama yang tidak
mereka kenal: `box.url(3000, { asLocalhost: true })`.

## Yang biasanya dibutuhkan berikutnya

- **Ukuran:** `memoryMb` (512, di server kecil kurang dari itu), `cpus` (1), `diskMb` (1024), dan
  lamanya: `timeoutS`. Semua sandbox berbagi sebagian memori server, 382 MB di server 2 GB dan 837 MB
  di server 4 GB, jadi mintalah sebanyak yang dibutuhkan kodenya.
- **Perintah lain di tempat yang sama:** `box.run(['npm', 'test'])`, atau `keepS: 300` di panggilan
  pertama lalu `sandboxes.get(result.sandboxId)`.
- **Saat pengguna pergi:** kirim `signal: c.req.raw.signal`, dan perintahnya berakhir bersama
  request-nya.
- **Yang sedang berjalan:** `await sandboxes.list({ label: 'user:42', state: 'running' })`.

## Error yang perlu ditangani

| `error.code` | Arti |
| --- | --- |
| `no_room` | Jatah untuk sandbox sedang terpakai semua. `error.retryAfter` menyebutkan kapan ada yang berakhir, bila itu membantu. |
| `rate_limited` | Terlalu banyak sekaligus; tunggu `error.retryAfter` detik. |
| `validation_failed` | Belum ada yang dijalankan; `error.errors` menyebutkan field-nya, misalnya `image` yang tidak ada. |
| `sandbox_ended` | Waktunya habis, atau sesuatu di dalamnya memakai memori lebih dari jatahnya. Buat yang baru. |
| `forbidden` | Belum ada yang mengizinkannya untuk kode proyek ini. |
| `not_supported` | Server ini tidak dapat menjalankannya. |
