# Memasang Tebby di server sendiri

Image: `ghcr.io/rafaelvitoadrian/akunkeuangan-finance-agent`, untuk Intel/AMD (`amd64`) dan ARM (`arm64`). Server memerlukan Docker dengan Compose v2.

## 1. Ambil file

```bash
mkdir -p ~/tebby && cd ~/tebby
```

```bash
curl -fsSLO https://raw.githubusercontent.com/rafaelvitoadrian/akunkeuangan-finance-agent/main/docker/compose.yaml
```

```bash
curl -fsSL https://raw.githubusercontent.com/rafaelvitoadrian/akunkeuangan-finance-agent/main/docker/.env.example -o .env && chmod 600 .env
```

## 2. Isi `.env`

| Nama | Isi |
| --- | --- |
| `AKUN_AI_CUSTOM_BASE__URL` | Alamat router model AI, biasanya berakhiran `/v1` |
| `AKUN_AI_CUSTOM_API__KEY` | API key router itu |
| `AKUN_AI_CUSTOM_MODEL` | Nama model |
| `AGENT_ALLOWED_BACKENDS` | Alamat backend iFintrack, sama persis dengan yang dipakai aplikasi |

Yang lain boleh dibiarkan. Jika nilai memuat tanda `$`, tulis `$$`.

## 3. Jalankan

```bash
docker compose up -d
```

```bash
docker compose ps
```

Statusnya harus `healthy`. Lalu pastikan model AI ikut menjawab; hasilnya harus memuat `"status":"UP"`:

```bash
curl http://127.0.0.1:4111/__akun/agent/health
```

`DOWN` berarti router menolak atau tidak dapat dihubungi. Kodenya memberi petunjuk: `PROVIDER_AUTH` untuk API key, `PROVIDER_UNAVAILABLE` untuk alamat atau layanan yang mati.

Jika `docker compose up` menjawab `denied` atau `unauthorized`, paket image masih privat. Buka halaman paketnya di GitHub, pilih **Package settings → Change visibility → Public**, atau masuk dengan token yang memiliki izin `read:packages`:

```bash
docker login ghcr.io
```

## 4. Pasang HTTPS

Tebby hanya mendengarkan di server itu sendiri. Aplikasi memerlukan alamat HTTPS, jadi pasang reverse proxy di depannya. Contoh `Caddyfile`, yang mengurus sertifikatnya sendiri:

```text
tebby.contoh.com {
    reverse_proxy 127.0.0.1:4111 {
        flush_interval -1
    }
}
```

Dengan Nginx, tambahkan `proxy_buffering off;`, `proxy_read_timeout 330s;`, dan `client_max_body_size 6m;` supaya jawaban tampil bertahap dan lampiran dapat diunggah. Teruskan juga header `Host` aslinya.

## 5. Arahkan aplikasi ke server ini

- **Android:** ganti variabel `AGENT_HOST` di environment `android-release` dengan alamat baru, lalu build rilis. Isinya tanpa path, misalnya `https://tebby.contoh.com`.
- **Web fintrack:** situsnya memakai Tebby di Cloudflare lewat service binding, bukan alamat ini. Selama itu belum diubah, web dan Android memiliki riwayat chat terpisah.
- Situs lain yang memanggil Tebby langsung dari browser harus dicantumkan di `AGENT_ALLOWED_ORIGINS`.

Riwayat chat di Cloudflare tidak ikut pindah.

## Memperbarui

```bash
docker compose pull && docker compose up -d
```

`latest` mengikuti `main`. Untuk versi tetap, isi `TEBBY_VERSION` dengan nomor rilis (tag `v1.0.0` menjadi `1.0.0`) atau `sha-` diikuti 7 huruf pertama commit. Perubahan database berjalan sendiri saat container mulai.

## Cadangan

Semua percakapan ada di volume `tebby_tebby-data`. Hentikan dulu supaya salinannya utuh:

```bash
docker compose stop
```

```bash
docker run --rm -v tebby_tebby-data:/data:ro -v "$PWD":/backup alpine tar czf /backup/tebby-data.tar.gz -C /data .
```

```bash
docker compose start
```

`docker compose down -v` menghapus volume itu beserta semua percakapan.

## Pemantauan

Grafana dapat menampilkan jumlah pertanyaan, kecepatan, dan penyebab kegagalan. Pemasangannya ada di [GRAFANA.md](GRAFANA.md).

## Batasan

- Jalankan satu container saja. Database-nya satu file SQLite, jadi tidak untuk beberapa server sekaligus.
- Percakapan tanpa aktivitas selama 365 hari dihapus. Ubah `AGENT_RETENTION_DAYS`, atau isi `0` untuk menyimpannya terus.
