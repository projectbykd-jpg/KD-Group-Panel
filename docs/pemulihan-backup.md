# Memulihkan backup KD-Agent

Backup (`.kdbak`) hanya bisa dibuka dengan file kunci pemulihan yang kodenya sama dengan yang tertulis di nama file backup.

## 1. Buka file backup
- Dari panel: Admin › Backup › Uji pemulihan › UJI SEKARANG › UNDUH .SQL
- Tanpa panel (panel mati): di folder `panel-worker`, jalankan `npm ci` lalu
  `npx tsx scripts/backup-restore.mts <file.kdbak> <kunci.json> <folder-hasil>` (Node 22.13+).

Hasilnya satu file per database: `d1.sql` (akun, pengaturan, prediksi, log), `turso2.sql` (data panel), `turso1.sql` (Bot News).
Skrip juga membuat `.sqlite` yang bisa dibuka dengan DB Browser for SQLite.

## 2. Muat ke database BARU yang kosong
Jangan menimpa database yang sedang dipakai.
- D1: `npx wrangler d1 create kd-pulih`, lalu `npx wrangler d1 execute kd-pulih --remote --file d1.sql`
- Turso: `turso db create kd-pulih2`, lalu `turso db shell kd-pulih2 < turso2.sql` (sama untuk `turso1.sql`)

## 3. Arahkan panel
- D1: ganti `database_id` di `panel-worker/wrangler.jsonc`, lalu deploy.
- Turso: ganti secret GitHub `TURSO_SPARE_URL`/`TURSO_SPARE_TOKEN` (turso2) dan `TURSO_URL`/`TURSO_TOKEN` (turso1), lalu deploy.

Semua orang perlu login ulang. File foto, video, dan suara di chat tidak ada di backup. Hapus file `.sql` dan `.sqlite` setelah selesai:
isinya tidak terenkripsi.
