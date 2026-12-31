## Deployment 27 November 2026, 21.59 WIB

Layout chat baru, mode persetujuan per chat, tambah/ubah nama/hapus chat, dan timeout/retry sudah dideploy ke `https://akunkeuangan.rafaelvito.online`. Worker Mastra aktif versi `9d82e2b2-4d91-4fe9-976a-ca0fce6b8ea5`; Worker UI versi `8531428a-e38c-4095-a142-01b37fc5ff96`.

Tidak ada migrasi D1 tertunda. Verifikasi publik mendapatkan HTTP 200 untuk halaman, health check, dan konfigurasi agent; endpoint thread tanpa login tetap HTTP 401. Hash SHA-256 JavaScript utama, stylesheet dan chunk FinanceAgentChat sama dengan build lokal yang diuji. Hasil tersimpan di `verification/tebby-production-verification.json`. Pemeriksaan deployment tidak membuat atau mengubah data keuangan. Pengujian sebelumnya: 101 tes aplikasi, 53 tes agent, 23 tes browser, TypeScript dan build lulus.

## Kontrol chat dan ketahanan request (27 November 2026)

Chat memiliki batas total 5 menit. Pembacaan backend memiliki batas 60 detik per percobaan. HTTP 408/429/500/502/503/504 dan gangguan jaringan sebelum respons dicoba ulang maksimal 3 kali (model AI: 2 kali, dengan batas 60 detik sampai jawaban mulai), dengan backoff serta Retry-After; batas total dan tombol Stop tetap berlaku. Tidak ada retry otomatis setelah stream mulai dikonsumsi, ataupun pada penyimpanan finansial yang hasilnya belum pasti.

Pilihan persetujuan tersimpan dalam metadata thread milik sesi: `ask` meminta semua persetujuan; `auto` menyetujui penambahan otomatis, sementara edit tetap manual; `full` menyetujui tambah/edit otomatis. Semua mode tetap memeriksa izin backend, kepemilikan, fingerprint pratinjau, kedaluwarsa dan klaim atomik sebelum simpan. UI hanya menjalankan persetujuan otomatis untuk usulan baru, bukan kartu pending yang dipulihkan dari riwayat. Rangkaian tugas melanjutkan setelah status `applied` diverifikasi.

`PATCH /threads/:id` menerima `title` (1–120 karakter) atau `approvalMode`. Pengubahan nama mempertahankan metadata dan mengunci judul manual. `DELETE /threads/:id` menghapus thread, pesan, lampiran dan usulan milik thread tersebut; tidak menghapus data rekening atau transaksi backend. Chat baru memakai mode `ask`.

# Integrasi iFintrack MCP pada Mastra

## Alur terbaru

- Produksi menggunakan `https://api-ifintrack.rafaelvito.online` sebagai backend Mastra dan Server bawaan di layar login. Sesi Mastra memeriksa Bearer pada origin yang sama dengan tempat pengguna masuk. Jika browser masih menyimpan Server lama, pilih Server baru saat login kembali. Percakapan tetap dipisah berdasarkan backend dan identitas terverifikasi.
- Worker menyusun konteks Markdown dari pesan yang tersimpan pada percakapan pengguna. Maksimum 16 pesan terakhir dan 5.000 karakter. Riwayat lengkap untuk tampilan chat tetap disimpan di D1. Output tool historis tidak dimasukkan ulang ke prompt.
- Mastra memakai nama rekening yang disebut pengguna secara langsung; bila tidak ada yang cocok, jawabannya memuat nama rekening yang tersedia. Daftar transaksi dibatasi pada rekening terpilih dan difilter menurut periode serta kriteria pertanyaan. Lihat **Pembacaan data besar** untuk pembagian kerja antara backend dan Worker. Daftar yang dikirim ke router dibatasi 25 hasil per halaman. Cakupan semua rekening hanya dipakai bila pengguna memintanya, termasuk lewat jawaban pendek seperti "semua" dan pertanyaan lanjutannya. Saldo dan perbandingan dua periode dihitung oleh tool `get_balances` dan `compare_periods`, bukan oleh model.
- Tambah dan edit rekening, kategori, serta transaksi tersedia melalui kartu usulan. Penyimpanan memerlukan **Setujui dan simpan**. Worker memeriksa izin Initiate dan snapshot terbaru, lalu mengklaim keputusan di D1 sebelum mengirim satu request tulis. Bila hasil simpan belum pasti, status dapat diperiksa tanpa mengulang operasi. Bila backend menolak isinya (HTTP 4xx), kartu menjadi `declined` beserta alasannya; HTTP 401/429 mengembalikan kartu ke `pending`.
- Riwayat terikat pada ID pengguna dari header `X-User-Id` pada pemeriksaan sesi. Pengguna baru yang memakai ulang nama login lama mendapat riwayat kosong. Backend tanpa header itu tetap memakai nama login.

## Pembacaan data besar

| Pertanyaan | Permintaan ke backend | Batas |
| --- | --- | --- |
| Total per periode, kategori, atau arah | `GET /api/v1/transaksikeuangan/report` | Tidak bergantung pada jumlah transaksi |
| Daftar transaksi per periode atau kategori | `GET /api/v1/transaksikeuangan/lists` dengan `page`/`limit` | Satu halaman, maksimal 200 baris |
| Pencarian nama | `lists` dengan `search` dan periode, lalu dicocokkan persis di Worker | 8 MB atau 10.000 baris hasil per rekening |
| Daftar per arah (masuk/keluar) | `lists` dengan periode, lalu disaring di Worker | 8 MB atau 10.000 transaksi per rekening dalam periode itu |

- Arah transaksi mengikuti jenis kategori, sedangkan filter `jenis` pada `lists` membaca kolom transaksi. Karena itu daftar per arah disaring di Worker.
- Backend tanpa `report` (HTTP 404/405) atau tanpa `pagination` tetap dibaca dengan cara lama beserta batasnya.
- Jumlah transaksi di laporan harus sama dengan jumlah per kategori, dan isi halaman harus sesuai `total`. Jika tidak, atau jika ada transaksi yang nominal atau arahnya tidak valid, analisis dibatalkan.
- Transaksi tanpa tanggal tidak termasuk periode mana pun, sama seperti laporan di aplikasi.
- `report_transactions` adalah tambahan di luar registry upstream. Tool ini memerlukan izin View untuk rekening, kategori, dan transaksi.

## Kelanjutan tugas Tebby

Asisten tampil dan memperkenalkan diri sebagai **Tebby**. Setelah kartu perubahan berstatus `applied`, UI mengirim `continuationProposalId` ke `/chat`. Server memeriksa kepemilikan thread, kartu pada jawaban terakhir, dan hasil simpan yang sebenarnya. Klaim atomik D1 membatasi kelanjutan menjadi satu kali untuk setiap kartu; status dari browser bukan bukti penyimpanan.

Tebby kemudian menyiapkan satu perubahan berikutnya, tetap menunggu persetujuan pada kartunya. Setelah jumlah yang diminta selesai, Tebby memberikan ringkasan akhir. Jika jumlah belum disebutkan, Tebby menanyakannya sebelum memulai rangkaian. Penolakan, hasil simpan belum pasti, atau penghentian pengguna tidak memicu kelanjutan otomatis.

Instruksi awal dan hitungan perubahan berhasil disimpan dalam metadata pesan kelanjutan milik server. Konteks ini bertahan ketika rangkaian melewati batas riwayat ringkas. Pesan pemicu internal tidak ditampilkan sebagai pesan pengguna saat riwayat dipulihkan. `verifiedActionContext` membaca status usulan langsung dari penyimpanan sebelum menyusun konteks model.

Migrasi `0003_finance_continuation.sql` menambahkan kolom klaim kelanjutan. Terapkan pada D1 sebelum deploy agent. Pengujian mencakup dua persetujuan berurutan tanpa mengetik “lanjut”, kemajuan 20 transaksi melewati jendela riwayat, klaim bersamaan, penolakan, hasil simpan tidak pasti, dan pemulihan kartu yang sudah diproses. Tidak ada mutasi pada backend finansial produksi dalam pengujian ini.

Verifikasi 26 November 2026 lulus 101 tes aplikasi, 37 tes Mastra, 13 tes browser chat, TypeScript, build React, dan dry-run Worker. Migrasi `0003` diterapkan di D1 produksi. Worker Mastra versi `5d171740-7af7-48a7-ade4-f2a7f8aa94fd` dan UI versi `ee379390-00c1-47f5-ba4c-adb714648046` sudah aktif. Uji publik dengan sesi login berhasil menerima jawaban bernama Tebby dan memulihkan riwayat; tanpa Bearer mendapat HTTP 401. Rangkaian penyimpanan diuji dengan fixture, sedangkan uji publik tidak memanggil tool finansial.

Verifikasi sebelumnya lulus 101 tes aplikasi, 35 tes Mastra, dan 11 tes browser chat. Keenam mutasi diuji dengan data simulasi. Migrasi `0002_finance_actions.sql` diterapkan di D1 produksi. Worker Mastra versi `134dfa59-5495-4a9b-b770-6f5e907f2980` dan Worker UI versi `909e8be2-b141-41b7-8834-27c79134cd2f` aktif pada tahap tersebut. Pemeriksaan publik memastikan build baru dan backend `dev-ifintrack` serta penolakan permintaan tanpa Bearer dan backend lama. Uji router terpisah menggunakan kredensial lokal mendapat HTTP 401. Tidak ada mutasi finansial pada backend produksi selama pengujian.

Bagian berikut mendokumentasikan integrasi baca dan hasil deployment sebelumnya.

Adapter membaca rekening, kategori, dan transaksi melalui implementasi MCP di dalam proses Mastra. Sumber kontraknya adalah [iFintrack MCP commit d59cfb3](https://github.com/rafaelvitoadrian/mcp-ifintrack/tree/d59cfb3f8cccdc2a1a8e24368d8179a4b47a77fe). Panduan upstream menjelaskan penggunaan Bearer token dari host. [CHATBOT_INSTALL.md](https://github.com/rafaelvitoadrian/mcp-ifintrack/blob/d59cfb3f8cccdc2a1a8e24368d8179a4b47a77fe/CHATBOT_INSTALL.md)

`agent-service/src/mcp-finance.ts` mengadaptasi tiga operasi baca dari registry iFintrack dan endpoint backend yang dipakainya. Client dan server melakukan inisialisasi dan panggilan tool melalui `InMemoryTransport` dari SDK MCP resmi versi 1.32.2, sesuai lockfile upstream. Express dan transport HTTP upstream digunakan sebagai referensi untuk autentikasi, sedangkan adapter berjalan pada runtime Web Cloudflare Workers. [Registry iFintrack](https://github.com/rafaelvitoadrian/mcp-ifintrack/blob/d59cfb3f8cccdc2a1a8e24368d8179a4b47a77fe/server/src/tools/registry.ts)

1. Pengguna login lewat aplikasi. Worker memverifikasi Bearer sesi pada backend yang sudah diizinkan, kemudian memasangnya hanya pada client baca untuk permintaan tersebut.
2. Server MCP internal memeriksa level minimal View dan kepemilikan rekening. Registry internal berisi `list_accounts`, `list_categories`, `list_transactions`, dan `report_transactions`.
3. Mastra menerima total dari laporan backend atau satu halaman daftar, dan hanya membaca seluruh baris bila diperlukan (lihat **Pembacaan data besar**). Respons backend parsial, terpotong, salah format, atau salah kepemilikan menghentikan pembacaan.

Token tetap berada di memori permintaan Worker dan header ke origin backend sesi. Pengguna memakai login aplikasi yang sudah ada dan tidak perlu mengisi kredensial tambahan. Client backend menolak redirect dan tidak mengambil alamat host dari argumen tool. Proses MCP internal tidak memiliki route publik sendiri. Panggilan tulis pada chat lama tetap menggunakan mekanisme persetujuan aplikasi.

## Perubahan chat Mastra

- Kolom pesan mulai dari satu baris dan bertambah tinggi mengikuti isi. Baris bantuan di bawah kolom dihapus, sementara **Riwayat** dan **Baru** tersedia di toolbar. Tombol kirim berubah menjadi **Hentikan** selama permintaan berjalan.
- Contoh pertanyaan muncul pada percakapan kosong. Jawaban tampil dengan label, format Markdown, tombol salin dan aksi ulang. Detail pembacaan dapat dibuka untuk memeriksa hasil tiap tool.
- Saat membaca pesan lama, posisi gulir dipertahankan. **Pesan terbaru** mengembalikan pengguna ke akhir. Gagal kirim dapat dicoba lagi tanpa menambah satu salinan pesan baru.
- Tanggal kalender lokal, timestamp epoch, tanggal berzona dan array tanggal dinormalisasi sebelum pengelompokan periode. Untuk timestamp yang menunjuk waktu absolut, gunakan zona agent yang diatur ke `Asia/Jakarta` pada produksi. Bila tanggal tidak dapat dibaca, tool menyatakan pembacaan gagal agar total tidak keliru.

## Verifikasi 25 November 2026

- `npm run check` lulus 101 tes aplikasi, build dan pemeriksaan sintaks server.
- `npm run agent:test` lulus 28 tes. Fixture memeriksa isolasi token dan origin, izin View, kepemilikan, penolakan data parsial, desimal dan pergantian tanggal di Jakarta.
- TypeScript dan Wrangler dry-run lulus. Bundle Worker Mastra berukuran sekitar 2.260 KiB gzip.
- Regresi browser Edge lulus 67 tes. Tiga tes lama yang menulis ulang screenshot dokumentasi tidak dijalankan. Skenario chat menguji login fixture, Bearer sesi, status sesi kedaluwarsa, kirim, stop, ulang, histori, salin, rincian pembacaan dan navigasi gulir. Pemeriksaan tampilan mencakup tema terang dan gelap serta lebar 320 hingga 1440 px.

## Pemeriksaan antislop untuk perubahan chat

- **Arah visual dan tujuan lulus.** Tema terminal mengacu pada `.21st/DESIGN.md`. Energy 1, Rhythm 2, Motion 1. Tata letak mengutamakan isi percakapan, amber tetap sebagai aksen utama, dan tidak ada aset baru atau angka dekoratif.
- **Layout, tema dan keterbacaan lulus.** Screenshot 320 px menampilkan toolbar dan placeholder satu baris tanpa terpotong. Kontras teks jawaban terhadap permukaan kartu sekitar 13,44:1 pada tema gelap dan 15,04:1 pada tema terang.
- **Kontrol dan keadaan chat lulus pada fixture.** Enter, Shift+Enter, disclosure, tombol kirim, hentikan, ulang, salin, riwayat dan kembali ke pesan terbaru memiliki perilaku yang dapat diuji. Status muat dan gagal menyebut operasi yang berlangsung serta tindakan yang tersedia. Animasi proses mengikuti operasi yang nyata dan menghormati reduced motion.
- **Komentar kode ditinjau.** Catatan pada adapter menjelaskan batas paginasi dan hubungan ke kontrak upstream.

## Deployment Cloudflare

- Worker Mastra `akunkeuangan-finance-agent` versi `6459984c-be28-415d-b788-eae9d4801b3b`.
- Worker UI `akunkeuangan-web-react` versi `f28e076b-1923-44cb-a095-6a3a5017fc90`.
- Domain aplikasi dan aset build baru merespons HTTP 200. Endpoint config mengembalikan `dataProvider: ifintrack-mcp` pada Worker langsung dan melalui domain aplikasi. Permintaan riwayat tanpa sesi mendapat HTTP 401.
- Login pada backend default `https://api-fintrack.rafaelvito.online` merespons HTTP 404 saat diuji. Karena itu, penggunaan data nyata dengan sesi produksi belum dapat diverifikasi. Pengujian autentikasi dan tool lengkap memakai fixture lokal.

## Catat cepat

`POST /quick-entry` dengan `{"accountId": 1, "text": "kopi 25 ribu, parkir 5 ribu"}` mengembalikan daftar untuk ditinjau:

```json
{"items":[{"name":"Kopi","amount":25000,"type":2,"categoryId":12,"date":"2026-10-03"}]}
```

- Endpoint ini **tidak menyimpan apa pun**. Aplikasi menampilkan daftarnya, lalu menyimpan yang disetujui pengguna ke backend dengan sesi pengguna itu.
- Perlu izin Initiate pada AI Chatbot dan Transaction, serta View pada AkunKeuangan dan Category. Permintaan ikut dihitung dalam batas harian.
- `type` 1 = pemasukan, 2 = pengeluaran. `categoryId` hanya berisi kategori kantong itu dengan arah yang sama; selain itu `null`. Maksimal 20 transaksi per permintaan.
- `QUICK_ENTRY_EMPTY` (422) berarti tidak ada nominal yang terbaca; `QUICK_ENTRY_UNREADABLE` (502) berarti model tidak menjawab dengan format yang diminta.

Transfer antar kantong dari backend tidak dihitung sebagai pemasukan atau pengeluaran dalam total Tebby.
