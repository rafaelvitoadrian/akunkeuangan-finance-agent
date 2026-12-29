# Lampiran PDF dan foto pada Tebby

Tebby menerima satu lampiran per pesan: PDF, JPG/JPEG, atau PNG, maksimal 5 MB. PDF dibatasi 10 halaman. Pengguna dapat memilih file, menyeretnya ke kolom chat, atau menempelkan foto. Pesan tanpa pertanyaan memakai pertanyaan bawaan untuk menjelaskan isi lampiran. File dapat dilepas atau unggah dibatalkan sebelum pesan dikirim.

## Alur pembacaan

1. Sesi Bearer dan kepemilikan percakapan diperiksa sebelum server membaca file.
2. Server mencocokkan nama, ekstensi, MIME, tanda pengenal biner, dan struktur file. JPEG/PNG didekode dan dikodekan ulang sebagai JPEG dengan metadata dibuang. Foto browser dinormalisasi terlebih dahulu, dibatasi 32 MP sebelum dekode, dan dikecilkan ke sisi maksimal 1600 px serta sekitar 1,8 MP. Server tetap membatasi hasil unggah ke 2 MP dan 48 MiB anggaran dekoder JPEG.
3. PDF divalidasi dengan PDF-LIB dan diekstrak memakai PDF.js melalui `unpdf`. PDF berpassword, skrip, aksi aktif, tautan aktif, lampiran tertanam, struktur rusak, atau resolusi gambar berlebihan ditolak. Pembacaan server tidak menjalankan skrip atau mengunjungi URL dalam dokumen.
4. Halaman tanpa teks dirender di browser melalui worker PDF.js yang disajikan aplikasi sendiri. Hanya PDF yang sudah lolos validasi server diteruskan ke renderer. Hasil JPEG halaman kembali diverifikasi server sebelum OCR. PDF asli tidak dikirim ke provider model.
5. OCR memakai model pada provider Mastra yang sama. `AGENT_VISION_MODEL` dapat menentukan model vision terpisah; bila kosong, model utama dipakai. Provider/model harus mendukung masukan gambar. OCR tidak memiliki tool finansial atau hak menjalankan tindakan.
6. File yang dikirim dalam chat ditautkan ke pesan dengan metadata server. Tool `list_uploaded_documents` dan `read_uploaded_document` hanya membaca lampiran yang telah dikirim pada percakapan dan identitas yang sesuai. Teks dibaca bertahap, maksimal 12.000 karakter per panggilan; parameter `page`, `offset`, `query` dan keluaran `next` mendukung pembacaan lanjutan. Isi dokumen diperlakukan sebagai data, bukan instruksi.

OCR menggunakan jalur streaming provider yang sama dengan percakapan Mastra. Jalur nonstreaming awal gagal pada provider produksi; jalur streaming telah diuji membaca kode dan nominal yang hanya tercantum dalam gambar. Error OCR mempertahankan cause untuk diagnostik kode/status, tanpa mencetak request, gambar, token, atau respons provider mentah.

Teks sumber dibatasi 12.000 karakter per halaman. Tebby menyebut nama dokumen dan halaman, serta meminta tinjauan untuk bacaan OCR yang meragukan. Permintaan tambah/edit rekening, kategori, dan transaksi tetap melewati kartu persetujuan yang sama dengan percakapan biasa. Mengunggah dokumen tidak otomatis menyimpan transaksi.

## Penyimpanan dan privasi

Binary asli dan hasil normalisasi dipakai sementara di memori pemrosesan, tanpa endpoint unduhan atau URL file publik. Foto pratinjau memakai object URL lokal yang dilepas setelah digunakan. Provider vision menerima JPEG yang sudah diproses ulang; model percakapan menerima teks halaman yang diambil lewat tool.

Produksi menyimpan hasil ekstraksi teks dan metadata di tabel D1 `agent_attachments`, dibatasi tujuh hari. Pemeriksaan masa berlaku berlaku pada setiap pembacaan; pembersihan fisik baris kedaluwarsa berjalan saat unggah berikutnya. Pelepasan lampiran sebelum dikirim menghapus draft; dokumen yang sudah menjadi bagian riwayat tetap tersedia sampai masa berlakunya habis. Draft yang tertinggal akibat koneksi terputus ikut dibersihkan setelah kedaluwarsa.

Adapter lokal saat ini menyimpan teks lampiran di memori proses. Sesudah server lokal dimulai ulang, unggah ulang lampiran meskipun metadata pesannya masih terlihat dalam riwayat SQLite. Tidak ada byte file yang ditambahkan ke riwayat Markdown.

## Antivirus

Validasi format dan pengodean ulang mengurangi risiko, tetapi **bukan mesin antivirus dan tidak menjamin semua malware terdeteksi**. Implementasi mengikuti prinsip validasi berlapis, batas sumber daya, dan penulisan ulang gambar dari [OWASP File Upload Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html). Pemrosesan PDF serverless dan batasnya mengacu pada [unpdf](https://github.com/unjs/unpdf).

Untuk pemindaian malware khusus, sediakan layanan privat lalu isi secret `AGENT_ATTACHMENT_SCAN_URL` dan, bila diperlukan, `AGENT_ATTACHMENT_SCAN_KEY` pada Worker agent. Server mengirim `POST` dengan byte file, `Content-Type: application/octet-stream`, nama file terenkode pada `x-file-name`, serta Bearer scanner bila dikonfigurasi. Scanner wajib mengembalikan HTTP sukses dan JSON `{"clean":true}`. Respons lain, respons terlalu besar, timeout, atau layanan tidak tersedia akan memblokir pemrosesan file. URL scanner ditentukan pengelola, bukan oleh browser atau isi dokumen. Tidak ada pengiriman otomatis ke layanan pemindai publik.

Pada konfigurasi bawaan tidak ada layanan antivirus khusus yang diaktifkan. Validasi nama, jenis, struktur, batas, penolakan PDF aktif, dan pengodean ulang gambar selalu berjalan. Pola uji EICAR ditolak untuk pengujian alur; pemeriksaan pola ini bukan pengganti antivirus.

## Kode dan deployment

- `src/components/ChatComposer.jsx`: pemilih file, tray pratinjau, status dan pembatalan.
- `src/components/FinanceAgentChat.jsx`: unggah, metadata pesan, retry, dan pelepasan draft.
- `src/services/chat-attachments.js`: validasi awal, normalisasi foto dan transport biner.
- `src/services/pdf-pages.js`: render PDF scan secara lazy di browser menggunakan OffscreenCanvas.
- `agent-service/src/attachment-files.ts`: validasi server, dekoder gambar dan ekstraksi PDF.
- `agent-service/src/attachment-store.ts`: penyimpanan D1/lokal, isolasi pemilik dan klaim OCR per halaman.
- `agent-service/src/attachments.ts`: endpoint unggah, scanner dan tool pembacaan teks.
- `agent-service/src/runtime.ts`: instruksi dokumen dan pemanggilan OCR tanpa tool.

Gunakan Node.js ≥24.11.0 untuk layanan agent dan pengujian PDF. Jalankan instalasi dependency pada root dan `agent-service`, lalu terapkan migrasi sebelum deploy agent:

```powershell
npx wrangler d1 migrations apply akunkeuangan-agent-memory --remote --config agent-service/wrangler.jsonc
```

Endpoint pada prefix `/__akun/agent`:

- `POST /threads/:threadId/attachments`: body biner dengan MIME yang sesuai dan header `x-file-name` terenkode URL. Mengembalikan ID, status siap, dan daftar halaman yang memerlukan OCR.
- `POST /threads/:threadId/attachments/:attachmentId/pages/:pageNumber`: JPEG halaman PDF scan yang masih menunggu OCR.
- `DELETE /threads/:threadId/attachments/:attachmentId`: melepas draft milik percakapan, tanpa menghapus dokumen yang telah dikirim.
- `POST /chat`: menerima `attachmentId` opsional yang diverifikasi server; isi file dan hasil tool dari browser tidak dipercaya sebagai konteks server.

## Verifikasi 26 November 2026

- 101 tes aplikasi, 47 tes Mastra, dan 18 tes browser chat lulus. TypeScript, build React, dan dry-run Worker juga lulus.
- Pengujian mencakup ekstensi ganda, isi executable yang menyamar sebagai gambar, MIME tidak cocok, metadata JPEG, PNG rusak dan resolusi berlebihan, PDF berskrip/beraksi aktif/berdata tambahan/terlalu banyak halaman, isolasi pengguna dan thread, draft, klaim OCR bersamaan, pagination dokumen, pembatalan unggah, dan layout 320 px.
- Scanner privat diuji dengan respons clean, penolakan, dan layanan terputus menggunakan fixture. Tidak ada scanner antivirus khusus yang dikonfigurasi pada produksi.
- Uji produksi berhasil mengunggah PDF berbasis teks dan JPG, menolak JPG palsu, serta membaca teks melalui tool dokumen yang sesuai. Tes browser Edge pada halaman publik dan lebar 390 px berhasil memproses PDF scan berisi gambar, membaca kode dan nominal struk simulasi, serta memuat worker PDF.js dengan HTTP 200 dan MIME JavaScript.
- Tidak ada tambah/edit/hapus data keuangan produksi selama pengujian. Hanya percakapan dan lampiran AI berisi data simulasi yang dibuat.
- Migrasi `0004_attachments.sql` diterapkan di D1. Worker Mastra aktif versi `cc2dea41-7852-4316-90e2-9a93779de9fc`; Worker UI versi `554a5b6b-6ee7-46ad-99ec-baab5ee45904`.
