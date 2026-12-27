# Menambahkan sign-in ke aplikasi dalam 5 menit

Anda akan menambahkan tiga route dan membaca pengguna yang sedang masuk. Browser tidak pernah
melihat token: sesi disimpan dalam cookie terenkripsi yang `HttpOnly`.

## 1. Pasang

```sh
npm install https://github.com/oxarium/sdk/releases/download/v0.2.0/oxarium-sdk-0.2.0.tgz
```

## 2. Tambahkan tiga route

Hono:

```js
import { isOxariumError, oxarium } from '@oxarium/sdk';
import { Hono } from 'hono';

const ox = oxarium();
const app = new Hono();
app.get('/auth/login', ox.auth.login());
app.get('/auth/callback', ox.auth.callback());
app.post('/auth/logout', ox.auth.logout());
```

Next.js (App Router), satu file per route:

```js
// app/auth/login/route.js
import { oxarium } from '@oxarium/sdk';
export const GET = oxarium().auth.login();
// app/auth/callback/route.js: export const GET = oxarium().auth.callback();
// app/auth/logout/route.js:   export const POST = oxarium().auth.logout();
```

Buat klien satu kali (`lib/oxarium.js`) lalu impor di mana saja; aplikasi contoh melakukannya.

## 3. Baca pengguna

```js
app.get('/api/me', async (c) => {
  const user = await ox.auth.requireUser(c);
  return c.json({ id: user.id, email: user.email, plan: user.attributes.plan });
});

// Belum masuk: requireUser melempar error. Jawab dengan yang sudah disiapkan SDK:
// 401 untuk panggilan API, pengalihan ke /auth/login untuk pemuatan halaman.
app.onError((error) => (isOxariumError(error) && error.response) || new Response(null, { status: 500 }));
```

`ox.auth.getUser(request)` menjawab `null`, tidak melempar error.

Dengan `Request`/`Response` biasa (route handler Next.js, Bun, Deno, worker), bungkus jawaban
Anda agar cookie sesi yang diperbarui sampai ke browser:

```js
export async function GET(request) {
  const user = await ox.auth.getUser(request);
  return ox.auth.respond(request, Response.json({ email: user?.email ?? null }));
}
```

## 4. Tambahkan tombol

```js
import { login, logout } from '@oxarium/sdk/client';

signInButton.onclick = () => login();   // kembali ke halaman saat ini
signOutButton.onclick = () => logout(); // form POST; tautan bisa dipicu situs mana pun
```

Selesai. Deploy, buka aplikasi, lalu masuk.

## Yang biasanya dibutuhkan berikutnya

- **Mengembalikan pengguna ke suatu halaman:** `/auth/login?return_to=/pricing`. Hanya path
  aplikasi Anda sendiri yang diterima.
- **Langsung tahu saat pengguna diblokir atau keluar di tempat lain:**
  `ox.auth.requireUser(request, { fresh: true })` bertanya ke server; gunakan sebelum
  tindakan sensitif. Tanpa itu, sesi dipercaya hingga 10 menit.
- **Menyimpan data tentang pengguna** (paket, peran):
  `await ox.users.setAttributes(user.id, { plan: 'pro' })`, dibaca sebagai
  `user.attributes.plan`. Definisikan atributnya di dasbor terlebih dahulu.
- **Front end statis dengan layanan API sendiri** (template Vite + Hono): pasang API di
  bawah hostname layanan web (`mount = { service = "web", path = "/api" }` di
  `oxarium.toml`), sehingga browser melihat satu origin. Pasang route di
  bawah `/api`, beri tahu SDK dengan
  `oxarium({ routes: { login: '/api/auth/login', callback: '/api/auth/callback', logout: '/api/auth/logout', checkout: '/api/billing/checkout' } })`,
  dan berikan path yang sama ke tombol: `login({ routes: { login: '/api/auth/login' } })`.
  Dua hostname pada domain aplikasi milik platform tidak pernah berbagi sesi. Pada domain Anda
  sendiri (`app.example.com` dan `api.example.com`) bisa: gunakan
  `oxarium({ webOrigins: ['https://app.example.com'] })` dan panggil API dengan
  `credentials: 'include'`.
- **Server component Next.js** membaca pengguna dari header permintaan:
  `const user = await ox.auth.getUser(await headers())` (`headers` dari `next/headers`).
  Server component tidak dapat mengatur cookie, jadi panggilan ini tidak pernah memperbarui
  sesi. Memperbarui sesi adalah tugas proxy:

  ```js
  // proxy.js (Next.js 16; `middleware.js` yang mengekspor `middleware` di Next.js 15)
  import { ox } from './lib/oxarium.js';
  export const proxy = ox.auth.middleware({ protect: ['/dashboard'] }); // protect opsional
  export const config = { matcher: ['/((?!_next/|_oxarium/|favicon.ico).*)'] };
  ```

  Proxy berjalan di depan setiap halaman dan route yang cocok, memperbarui sesi yang hampir
  kedaluwarsa, mengatur cookie baru di browser, dan meneruskannya ke halaman yang dirender
  oleh permintaan yang sama. Halaman di luar matcher melihat sesi kedaluwarsa sebagai keluar.
- **Di belakang proxy** aplikasi bisa melihat alamatnya sendiri sebagai
  `http://localhost:8080`, dan sign-in akan kembali ke sana. Atur `OXARIUM_URL` (atau
  `oxarium({ appUrl })`) ke alamat publik, misalnya `https://app.example.com`.
- **Berjalan di luar Oxarium:** atur sendiri keempat variabel, atau berikan
  `oxarium({ apiUrl, signInUrl, clientId, secretKey })`. **Login pengguna** milik proyek di konsol
  menampilkan URL API, client ID, dan alamat halaman login; `OXARIUM_SIGN_IN_URL` adalah alamat itu tanpa
  path-nya. **Ganti** di sana menampilkan secret key baru satu kali. Di runtime edge, berikan binding-nya:
  `oxarium({ env })`.
- **Di komputer Anda sendiri:** tambahkan `http://localhost:3000/auth/callback` ke alamat redirect
  proyek. Variabelnya menentukan di mana Anda masuk: `OXARIUM_API_URL` milik preview berakhir dengan
  `/preview/<nama>`, dan dengan itu Anda masuk ke preview tersebut.

## Yang dikerjakan SDK untuk Anda

Authorization code dengan PKCE (S256), `state`, `nonce`, dan issuer jawaban diperiksa, token
diverifikasi dengan kunci proyek (ES256, issuer dan audience harus persis), refresh token dirotasi, cookie sesi
`__Host-oxa_session` (`HttpOnly`, `Secure`, `SameSite=Lax`, AES-256-GCM). Merotasi secret key
mengeluarkan semua pengguna.
