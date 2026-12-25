# Bereaksi terhadap pembayaran dan perubahan pengguna

Oxarium memanggil aplikasi Anda saat sesuatu terjadi: pembayaran lunas, langganan berakhir,
pengguna dihapus. Anda akan menambahkan satu route yang memverifikasi tiap panggilan dan
menjalankan kode Anda sekali per event. Sebelum mulai: tambahkan URL endpoint di dasbor
(Webhook), misalnya `https://app.example.com/webhooks/oxarium`.

## 1. Tambahkan route

```js
// Hono
app.post('/webhooks/oxarium', ox.webhooks.handler({
  'payment.paid': async (event) => {
    await fulfil(event.data.payment.id);
  },
  'user.deleted': async (event) => {
    await forget(event.data.user.id);
  },
}));

// Next.js: app/webhooks/oxarium/route.js
export const POST = ox.webhooks.handler({ 'payment.paid': async (event) => { /* … */ } });
```

Handler ini:

- memeriksa tanda tangan Ed25519 atas byte yang diterima persis, dengan kunci publik proyek
  (diambil dari `OXARIUM_API_URL` lalu di-cache);
- menolak panggilan yang lebih tua dari 5 menit;
- menolak event dari jenis environment yang lain (lihat di bawah);
- menjawab 200 tanpa menjalankan kode Anda untuk id event yang sudah ditangani;
- menjawab 500 saat kode Anda melempar error, sehingga Oxarium mencoba lagi nanti.

Event yang tidak Anda daftarkan dijawab 200 dan diabaikan.

## 2. Buat aman dijalankan dua kali

Pengiriman dilakukan setidaknya satu kali. Ingatan bawaan tentang event yang sudah ditangani
hidup di satu proses dan hilang saat restart, jadi buat pekerjaannya sendiri aman diulang,
atau beri handler penyimpanan yang tahan lama:

```js
const store = {
  has: async (id) => Boolean(await db.get('select 1 from webhook_events where id = $1', [id])),
  add: async (id) => { await db.run('insert into webhook_events (id) values ($1) on conflict do nothing', [id]); },
};
app.post('/webhooks/oxarium', ox.webhooks.handler(handlers, { store }));
```

## 3. Coba

Halaman Webhook di dasbor mengirim event uji dan menampilkan tiap pengiriman beserta jawaban
aplikasi Anda.

## Event

| Tipe | Kapan |
| --- | --- |
| `user.created`, `user.updated`, `user.deleted`, `user.banned`, `user.unbanned`, `user.disconnected` | Pengguna proyek Anda berubah. |
| `payment.paid`, `payment.failed`, `payment.expired`, `payment.refunded` | Status pembayaran berubah. |
| `subscription.started`, `subscription.renewed`, `subscription.ending`, `subscription.expired`, `subscription.canceled` | Langganan berubah. |
| `ledger.credited`, `ledger.debited` | Saldo ledger berpindah. |

Setiap event memiliki `id`, `type`, `created_at`, `environment`, dan `data`.

## Production dan preview

Preview menandatangani event-nya dengan kunci sendiri, dan setiap event menyebut jenis
environment asalnya (`environment`: `production` atau `preview`). Handler menolak event dari jenis
yang lain seperti menolak tanda tangan yang salah, jadi pembayaran uji di preview tidak pernah
menjalankan kode production. Di Oxarium jenisnya dibaca dari `OXARIUM_ENVIRONMENT_KIND`. Di tempat
lain, berikan sendiri:

```js
const ox = oxarium({ environment: 'production' });
```

Tanpa itu, verifikasi melempar `configuration` dan handler menjawab 503.

## Tanpa handler

Di framework yang memberi Anda body mentah:

```js
const event = await ox.webhooks.verify(rawBody, request.headers); // melempar `invalid_signature`
```

Untuk memverifikasi tanpa secret key, atau dengan kunci yang disematkan dari dasbor alih-alih
diambil:

```js
import { createWebhookVerifier } from '@oxarium/sdk/webhooks';

const verifier = createWebhookVerifier({
  keys: [{ key_id: 'wk-1', public_key: '…' }],
  environment: 'production', // jenis environment yang halaman Webhooks-nya memberi kunci itu
});
const event = await verifier.verify(rawBody, request.headers);
```

Berikan body persis seperti diterima (string atau byte). Body yang sudah di-parse lalu
diserialisasi ulang tidak lagi cocok dengan tanda tangannya.
