# Menagih kredit per pemakaian

Ledger menyimpan saldo per pengguna: kredit AI, token, menit. Anda akan memberi kredit,
memakainya, dan menampilkan saldo. Sebelum mulai: buat ledger di dasbor (Billing → Ledger),
misalnya `ai_credits`.

## 1. Pakai kredit saat pekerjaan dilakukan

```js
import { isOxariumError } from '@oxarium/sdk';

app.post('/api/summarize', async (c) => {
  const user = await ox.auth.requireUser(c);
  const { jobId, text } = await c.req.json();
  try {
    await ox.ledger.debit('ai_credits', user, 5, { reason: 'summary', idempotencyKey: `summary-${jobId}` });
  } catch (error) {
    if (isOxariumError(error, 'insufficient_balance')) return c.json({ code: 'no_credits' }, 402);
    throw error;
  }
  return c.json({ summary: await summarize(text) });
});
```

`idempotencyKey` (8 sampai 100 karakter) membuat pengulangan aman: kunci yang sama diterapkan
satu kali, dan pengulangan menjawab hasil pertama dengan `replayed: true`. Gunakan id dari hal
yang dibayar, jangan nilai acak yang dibuat server di setiap request.

Debit yang akan membuat saldo melewati batas bawahnya tidak memindahkan apa pun dan melempar
`insufficient_balance`.

## 2. Beri kredit

```js
await ox.ledger.credit('ai_credits', user, 100, {
  reason: 'welcome',
  idempotencyKey: `welcome-${user.id}`,
});
```

Untuk menjual kredit, buat produk yang mengkredit ledger saat dibayar (dasbor) lalu arahkan
pengguna ke checkout-nya ([billing](billing.md)); pengisian saldonya sendiri tidak perlu kode.

## 3. Tampilkan saldo

```js
const user = await ox.auth.requireUser(c);
const { ai_credits = 0 } = await user.balances; // dibaca sekali per request, saat pertama dipakai
```

Atau dengan id pengguna, di mana saja: `await ox.ledger.balance('ai_credits', userId)`.

## Yang biasanya dibutuhkan berikutnya

- **Riwayat:** `const { data, next_cursor } = await ox.ledger.entries('ai_credits', { user })`.
- **Jumlah adalah bilangan bulat.** Pilih langkah terkecil yang akan Anda tagih sebagai satuan
  (1 kredit, atau 1 token). SDK menolak pecahan dan jumlah nol atau negatif sebelum mengirim
  request.
- **Tagih sebelum atau sesudah berhasil?** Debit dulu bila pekerjaannya mahal (lalu kredit
  kembali dengan kunci seperti `refund-<jobId>` bila gagal); debit sesudahnya bila kegagalan
  gratis dapat diterima.

## Error yang perlu ditangani

| `error.code` | Arti |
| --- | --- |
| `insufficient_balance` | Tidak ada yang berpindah. Dokumen problem memuat saldo saat ini (`error.problem`). |
| `idempotency_key_reused` | Kunci yang sama dikirim dengan jumlah atau pengguna berbeda: bug di pemanggil. |
| `validation_failed` | Jumlah atau kunci tidak dapat diterima; `error.errors` menyebutkan field-nya. |
