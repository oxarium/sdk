# Menjual paket dan membatasi fitur untuk pembayar

Anda akan mengirim pengguna yang sudah masuk untuk membayar, lalu hanya mengizinkan pembayar
memakai suatu fitur. Sebelum mulai: buat produk di dasbor (Billing → Produk) yang memberi
entitlement, misalnya produk `pro_monthly` yang memberi `pro`, dan hubungkan penyedia
pembayaran.

## 1. Tambahkan route checkout

```js
// Hono
app.get('/billing/checkout', ox.billing.checkout());
// Next.js: app/billing/checkout/route.js
export const GET = ox.billing.checkout();
```

Route ini membuat pembayaran untuk pengguna yang sedang masuk (pengunjung yang belum masuk
diminta masuk dulu) lalu mengalihkan ke halaman pembayaran. Setelah membayar, pengguna kembali
ke halaman asalnya.

## 2. Tambahkan tombol

```js
import { checkout } from '@oxarium/sdk/client';

upgradeButton.onclick = () => checkout('pro_monthly');
```

## 3. Batasi fiturnya

```js
app.post('/api/report', async (c) => {
  const user = await ox.auth.requireUser(c);
  if (!(await ox.billing.hasAccess(user, 'pro'))) {
    return c.json({ code: 'upgrade_required' }, 402);
  }
  return c.json({ report: await buildReport(user) });
});
```

`hasAccess` bertanya ke platform dan mengingat jawabannya selama 30 detik per pengguna, jadi
murah dipanggil di setiap request. Karena itu pembayaran terlihat dalam 30 detik; untuk
bereaksi seketika, tangani webhook `payment.paid` ([webhook](webhooks.md)).

Periksa entitlement (`pro`), bukan produknya (`pro_monthly`): produk tahunan nanti bisa memberi
entitlement yang sama tanpa mengubah kode.

## Yang biasanya dibutuhkan berikutnya

- **Menentukan ke mana pembayar diarahkan:**
  `ox.billing.checkout({ successUrl: 'https://app.example.com/welcome', cancelUrl: 'https://app.example.com/pricing' })`.
- **Membuat checkout sendiri** (jumlah khusus, metadata, tamu):

  ```js
  const { url, paymentId } = await ox.billing.createCheckout({
    product: 'ebook',
    customer: { email: 'pembeli@example.com' }, // atau `user`
    successUrl: 'https://app.example.com/thanks',
    cancelUrl: 'https://app.example.com/',
    metadata: { campaign: 'launch' },
  });
  ```

  Tamu hanya dapat membeli produk sekali bayar; langganan memerlukan pengguna (`user_required`).
- **Membaca pembayaran:** `(await ox.billing.getPayment(paymentId)).status` bernilai `pending`,
  `awaiting_review`, `paid`, `failed`, `expired`, atau `refunded`.
- **Melihat yang dimiliki pengguna:** `ox.billing.entitlements(user)`,
  `ox.billing.subscriptions(user)`.
- **Jumlah** adalah bilangan bulat dalam satuan terkecil mata uang (`150000` untuk Rp 150.000,
  `1999` untuk $19,99). SDK menolak pecahan.

## Error yang perlu ditangani

| `error.code` | Arti |
| --- | --- |
| `no_payment_connection` | Belum ada penyedia pembayaran yang terhubung untuk environment ini. |
| `user_required` | Produknya langganan dan checkout tidak memiliki pengguna. |
| `validation_failed` | Ada field yang salah; `error.errors` menyebutkannya. |
