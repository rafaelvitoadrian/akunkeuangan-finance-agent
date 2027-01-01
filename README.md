# akunkeuangan-finance-agent

Tebby adalah agent keuangan Mastra yang berjalan pada Cloudflare Workers dengan D1, atau di server sendiri lewat [image Docker](docs/DOCKER.md). Repository ini mandiri: instalasi, tes, build, dan deployment tidak memerlukan checkout frontend.

## Mulai di laptop lain

Gunakan Node.js 24.11 atau lebih baru dan npm.

```powershell
git clone https://github.com/rafaelvitoadrian/akunkeuangan-finance-agent.git
cd akunkeuangan-finance-agent
npm ci
Copy-Item .env.example .env
npm run dev
```

Isi konfigurasi provider di .env menggunakan AKUN_AI_CUSTOM_BASE__URL, AKUN_AI_CUSTOM_API__KEY dan AKUN_AI_CUSTOM_MODEL. Secret produksi tetap disimpan di Worker Cloudflare. Untuk lokal, AGENT_ALLOWED_BACKENDS dan AGENT_ALLOWED_ORIGINS harus mengizinkan backend serta origin aplikasi yang dipakai. Login memakai Bearer user yang sedang masuk, bukan kredensial tetap di repository.

## Struktur

- src/worker.ts: entry point Cloudflare dan binding D1.
- src/runtime.ts: model, instruksi Tebby, OCR dan registrasi tools.
- src/handler.ts: auth, thread, stream, lampiran dan keputusan perubahan.
- src/tools.ts dan src/mcp-finance.ts: baca rekening, kategori, transaksi dan ringkasan.
- src/finance-actions.ts dan src/task-continuation.ts: proposal perubahan dan kelanjutan tugas.
- src/attachment-*.ts dan src/attachments.ts: validasi PDF/foto, penyimpanan dan tool dokumen.
- src/account-scope.ts: arti "semua rekening" dan pencarian nama rekening.
- src/access.ts, src/identity.ts, src/health.ts, src/retention.ts: izin AI Chatbot, pemilik riwayat, pemeriksaan model dan penghapusan percakapan lama.
- src/telemetry.ts: catatan kode dan durasi untuk Grafana, mati bila tidak diatur.
- src/services.ts dan src/sqlite.ts: penyimpanan yang sama untuk D1 (Cloudflare) dan SQLite (server sendiri).
- src/node.ts dan src/mastra/: server untuk Docker dan laptop, serta Studio.
- Dockerfile dan docker/: image serta contoh Compose.
- vendor/: salinan modul kompatibilitas MCP, DTO, konfigurasi dan izin yang dahulu berada di frontend. Semua impor mengarah ke dalam repository ini. File CommonJS dan ESM memiliki package scope sendiri.
- migrations/: migrasi D1 yang mempertahankan database produksi yang sama.
- tests/: fixture dan regresi agent, auth, D1, OCR, retry dan tools. Tes service binding frontend tetap dimiliki repository frontend.
- .github/workflows/: deploy Cloudflare, pembuatan image Docker, dan pemeriksaan berkala bahwa Tebby menjawab.

## Pengujian

```powershell
npm run check
npm test
npm run build
```

Build adalah dry-run Wrangler. Tes biasa memakai fixture tanpa API key dan tanpa mutasi finansial produksi. npm run test:provider adalah opt-in dan memerlukan konfigurasi provider sendiri.

## Cloudflare

Worker tujuan: akunkeuangan-finance-agent. Database: akunkeuangan-agent-memory. Nama Worker, ID database dan binding DB tetap sama; service binding FINANCE_AGENT pada frontend tidak berubah.

```powershell
npx wrangler login
npm run db:migrate
npm run deploy
```

keep_vars mempertahankan konfigurasi remote dan secret provider. Jangan menaruh API key dalam wrangler.jsonc, source, atau commit. .env, .dev.vars, data, build, dan database diabaikan Git.

## Batas dan penyimpanan

| Variabel | Bawaan | Arti |
| --- | --- | --- |
| AGENT_DAILY_MESSAGES | 200 | Pesan dan unggahan per pengguna per hari. 0 = tanpa batas |
| AGENT_RETENTION_DAYS | 365 | Percakapan tanpa aktivitas selama ini dihapus permanen, sekali sehari. 0 = simpan terus. Data keuangan tidak tersentuh |
| AGENT_MAX_ACCOUNTS | 40 (Docker: 200) | Rekening yang boleh dijumlahkan sekaligus |
| AGENT_FALLBACK_MODEL | kosong | Model cadangan bila model utama gagal sebelum menjawab |
| AGENT_FALLBACK_BASE_URL, AGENT_FALLBACK_API_KEY | provider utama | Isi bila model cadangan ada di layanan lain |

Pemantauan di Grafana bersifat opsional: lihat [docs/GRAFANA.md](docs/GRAFANA.md).

Chat memerlukan izin AI Chatbot: View untuk membaca riwayat, Initiate untuk mengirim pesan. Mode simpan otomatis berhenti setelah 25 perubahan per permintaan.

`GET /__akun/agent/health` menanyai model dan menjawab 503 bila model tidak menjawab. Hasilnya disimpan 5 menit (1 menit bila gagal), jadi alamat ini aman dibuka publik.

## CI/CD GitHub

Pull request menjalankan npm ci, TypeScript, tes dan dry-run build. Push ke main atau workflow_dispatch pada main menjalankan verifikasi yang sama, lalu migrasi D1, deploy Worker, dan smoke test publik yang juga memastikan model menjawab. Workflow monitor.yml mengulang smoke test itu tiap 3 jam untuk server sendiri (`ai-ifintrack.rafaelvito.online`) dan Worker Cloudflare secara terpisah; GitHub mengirim email bila salah satunya gagal. Push ke main dan tag v* juga menerbitkan image Docker, lihat docs/DOCKER.md. Deployment diserialkan agar tidak saling menimpa. Pull request tidak mendapat kredensial deploy.

Repository variable CLOUDFLARE_ACCOUNT_ID harus berisi akun Cloudflare tujuan. Repository Actions secret CLOUDFLARE_API_TOKEN harus memakai token Cloudflare dengan izin Workers Scripts Edit dan D1 Edit untuk akun tersebut. Sesi OAuth wrangler login dari laptop bukan kredensial CI dan tidak disalin ke GitHub. Secret provider model tetap berada di Worker, tidak diperlukan dalam GitHub Actions.

Tambahkan token di https://github.com/rafaelvitoadrian/akunkeuangan-finance-agent/settings/secrets/actions lalu jalankan ulang workflow yang gagal atau push perubahan berikutnya. Workflow sengaja gagal dengan pesan jelas jika token belum tersedia.

Lihat [panduan resmi Cloudflare](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/) dan [GitHub Actions secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets).

## Asal migrasi

Diekstrak dari agent-service dalam akunkeuangan-web-gui-vue. Repository lama dipertahankan sebagai referensi migrasi agar perubahan lokal yang belum di-commit tidak hilang. Pengembangan dan deployment agent berikutnya dilakukan di repository ini. UI PDF/foto dan frontend tetap berada di repository frontend; backend pemrosesannya ada di sini.

Dokumentasi lampiran di docs/TEBBY_ATTACHMENTS.md berasal dari migrasi dan beberapa path frontend merujuk repository frontend.
