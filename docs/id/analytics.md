# Menghitung kunjungan halaman dan event tanpa cookie

Anda akan menambahkan satu tag untuk kunjungan halaman dan satu baris untuk tiap event yang
penting. Tidak ada yang disimpan di browser, jadi tidak perlu banner persetujuan untuk ini.

## 1. Tambahkan tag

```html
<script defer src="/_oxarium/a.js"></script>
```

Platform menyajikan tag itu di hostname aplikasi Anda sendiri (sekitar 2 KB). Tag menghitung
kunjungan saat halaman dimuat dan saat navigasi sisi klien (`pushState`, mundur dan maju).

## 2. Hitung event di browser

```js
import { track } from '@oxarium/sdk/client';

signupButton.onclick = () => track('signup_clicked');
```

Tanpa bundler: `window.oxarium.track('signup_clicked')`.

## 3. Hitung event di server

```js
await ox.analytics.track('report_exported', { user });
```

Gunakan server untuk hal yang tidak boleh terlewat atau dipalsukan (pembelian, ekspor). Fungsi
ini tidak pernah melempar error dan menjawab `false` bila event tidak diterima, jadi tidak
dapat merusak request tempat ia dipanggil.

## Aturan

- Nama event: huruf kecil, angka, dan `_`, diawali huruf, paling banyak 40 karakter
  (`^[a-z][a-z0-9_]{0,39}$`). Nama lain dibuang.
- Tanpa analitik v2, event hanya membawa nama: tanpa properti, tanpa teks bebas. Masukkan variannya ke dalam nama
  (`plan_pro_selected`).
- `pageview`, `engagement`, dan `vitals` dikhususkan untuk tag.

## Yang dikirim

| Field | Contoh | Catatan |
| --- | --- | --- |
| `name` | `pageview` | |
| `path` | `/pricing` | Tanpa query string, tanpa fragmen, paling banyak 200 karakter. |
| `referrer` | `www.google.com` | Hanya host; kosong untuk kunjungan dari situs Anda sendiri. |
| `utm_source`, `utm_medium`, `utm_campaign` | `newsletter` | Dari URL halaman, masing-masing paling banyak 60 karakter. |

Tanpa cookie, tanpa `localStorage`, tanpa fingerprint. Browser otomatis (`navigator.webdriver`)
dan halaman prerender yang tidak pernah ditampilkan tidak mengirim apa pun.

## Dengan analitik v2

Bila instance menjalankan analitik v2, tag yang sama juga mengirim:

- `title` halaman, lebar layar, dan bahasa browser bersama tiap kunjungan halaman;
- `utm_term` dan `utm_content`;
- saat kunjungan halaman berakhir (pindah halaman, atau tab ditutup): satu event `engagement`
  berisi lama halaman terlihat, dan sekali per pemuatan satu event `vitals` (LCP, INP, CLS,
  TTFB) yang diukur dengan `PerformanceObserver` milik browser sendiri.

Dua panggilan tambahan:

```js
// Properti: paling banyak 30 kunci seperti nama event; masing-masing string (≤ 200 karakter), angka, atau boolean.
window.oxarium.track('plan_selected', { plan: 'pro', seats: 3 });

// Kaitkan kunjungan dengan pengguna yang sudah masuk: berikan access token auth Oxarium.
window.oxarium.identify(accessToken);
```

Di server, dengan v2: `ox.analytics.track('plan_bought', { user, props: { plan: 'pro' },
revenue: { minor: 150000, currency: 'IDR' } })` menyimpan properti dan nominalnya (dalam satuan terkecil).

`identify` mengirim token sekali per kunjungan halaman. Platform memeriksanya dan hanya
menyimpan ID pengguna, tidak pernah tokennya; token yang tidak valid atau kedaluwarsa membuat
kunjungan tetap anonim. Tag menyimpan token di memori untuk halaman itu saja. Tanpa v2,
field dan panggilan ini diabaikan.

## Memeriksa hasilnya

Buka aplikasi, lalu halaman Analitik di dasbor untuk environment tersebut: kunjungan muncul
dalam satu menit. Kunjungan Anda dari browser yang dikendalikan alat pengujian tidak dihitung.
