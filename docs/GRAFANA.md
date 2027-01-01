# Menghubungkan Tebby ke Grafana

Opsional. Selama `OTEL_EXPORTER_OTLP_ENDPOINT` kosong, Tebby tidak mengirim apa pun dan berjalan seperti biasa.

Bila sudah diisi tetapi Grafana mati, lambat, atau menolak datanya, Tebby tetap menjawab seperti biasa. Data dikirim di latar belakang tanpa ditunggu, dan yang gagal terkirim dibuang.

## 1. Ambil alamat dan kuncinya

**Grafana Cloud:** buka stack Anda di [grafana.com](https://grafana.com), pilih **Configure** pada kartu **OpenTelemetry**, lalu buat token. Salin nilai `OTEL_EXPORTER_OTLP_ENDPOINT` dan `OTEL_EXPORTER_OTLP_HEADERS`. Keduanya sama dengan yang dipakai backend iFintrack.

**Grafana di server sendiri:** perlu Loki 3 atau penerima OTLP yang meneruskan log ke Loki, misalnya Grafana Alloy. Isi alamat dasarnya, misalnya `http://alloy:4318`; Tebby menambahkan `/v1/logs` sendiri. Tebby di Cloudflare hanya dapat memakai alamat HTTPS yang terbuka di internet.

## 2. Isi variabel

| Nama | Isi |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Alamat dari langkah 1 |
| `OTEL_EXPORTER_OTLP_HEADERS` | Diawali `Authorization=Basic%20`. Kosongkan bila penerimanya tanpa kunci |

- **Docker:** `.env` di folder Tebby. File `compose.yaml` harus versi yang memuat kedua nama itu, jadi unduh ulang bila pemasangannya lama ([langkah 1](DOCKER.md)). Lalu `docker compose up -d`.
- **Cloudflare:** **Workers & Pages → akunkeuangan-finance-agent → Settings → Variables and Secrets**. Simpan keduanya sebagai **Secret**.

Nilai kedua adalah kunci rahasia. Jangan memasukkannya ke Git atau chat.

Untuk mematikan, kosongkan `OTEL_EXPORTER_OTLP_ENDPOINT` atau isi `OTEL_SDK_DISABLED=true`.

## 3. Impor dasbor

Di Grafana buka **Dashboards → New → Import**, unggah [`grafana/tebby-dashboard.json`](grafana/tebby-dashboard.json), lalu pilih sumber data Loki Anda di bagian atas dasbor. Tebby di Docker langsung melapor; versi Cloudflare baru tampil setelah dipakai, dan jawaban yang dihentikan pengguna di sana tidak tercatat.

Jika tetap kosong, cari `Grafana` di log Tebby. `HTTP 401` atau `403` berarti kuncinya salah atau tidak boleh menulis log, `HTTP 404` berarti alamatnya salah, dan `no connection` berarti alamatnya tidak dapat dihubungi.

## Peringatan yang disarankan

Tebby di Docker berhenti melapor (atur **No data** menjadi **Alerting**):

```text
sum(count_over_time({service_name="akunkeuangan-finance-agent"} | event="server.alive" [5m])) < 1
```

Layanan model AI bermasalah:

```text
sum(count_over_time({service_name="akunkeuangan-finance-agent"} | event="request.finished" | code=~"PROVIDER_.*|AGENT_TIMEOUT" [15m])) > 3
```

## Yang dikirim

Satu catatan per permintaan: pola alamat, metode, kode status, hasil (`ok`, `error`, `cancelled`), kode kesalahan, lama proses, waktu sampai kata pertama, dan `trace_id`, yang sama dengan "Referensi" di pesan kesalahan pengguna. Selain itu ada catatan saat model cadangan dipakai, percakapan gagal disimpan, dan tanda hidup tiap menit dari server Docker.

Pertanyaan, jawaban, lampiran, nama, nominal, email, dan token tidak dikirim.
