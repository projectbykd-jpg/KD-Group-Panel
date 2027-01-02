// Pengaturan sistem yang bisa diubah ADMIN dari menu Admin > Pengaturan Sistem.
// Disimpan di D1 settings (key "sys_*"). Kode membaca lewat getSys*() dengan
// batas min/max, jadi nilai rusak/di luar batas tidak bisa membuat sistem macet.
// Cache singkat per-isolate (15 dtk) supaya cron/request tidak membaca D1 berulang.

export type SysSettingDef = {
	key: string;
	group: string;
	label: string;
	hint: string;
	unit?: string;
	def: number;
	min: number;
	max: number;
};

export const SYS_SETTINGS: SysSettingDef[] = [
	{ key: "sys_menu_close_max_days", group: "Keamanan Login", label: "Maks. lama Tutup Menu otomatis", hint: "Batas paling jauh waktu 'Buka otomatis' di Admin > Tutup Menu, dihitung dari saat disimpan. Mencegah menu tertutup terlalu lama karena salah ketik tanggal. Tutup Menu tanpa jadwal tetap bisa dibuka kapan saja oleh admin.", unit: "hari", def: 30, min: 1, max: 365 },
	{ key: "sys_music_search_limit", group: "Musik", label: "Jumlah hasil Cari Judul (Musik)", hint: "Banyaknya lagu per pencarian di menu Musik (YouTube). Tidak memengaruhi kuota: satu pencarian tetap ±101 unit dari 10.000 unit gratis per hari.", unit: "lagu", def: 20, min: 5, max: 50 },
	{ key: "sys_music_cache_days", group: "Musik", label: "Simpan hasil Cari di YouTube", hint: "Hasil pencarian YouTube disimpan di database dan dipakai bersama semua akun: kata kunci yang sama dalam rentang ini TIDAK memotong kuota. Maks 30 hari (aturan YouTube).", unit: "hari", def: 7, min: 1, max: 30 },
	{ key: "sys_music_user_daily", group: "Musik", label: "Jatah Cari di YouTube per akun per hari", hint: "Batas pencarian YouTube (yang memotong kuota) per akun per hari, supaya satu orang tidak menghabiskan kuota tim. Pencarian di Perpustakaan, hasil tersimpan, dan memutar lagu tidak dihitung. ADMIN tidak dibatasi. 0 = tanpa batas.", unit: "kali", def: 15, min: 0, max: 500 },
	{ key: "sys_music_playlist_max", group: "Musik", label: "Maks. lagu diambil per playlist sumber", hint: "Banyaknya lagu yang diambil dari tiap playlist di Sumber Perpustakaan Musik setiap sinkron. Biaya: ±2 unit kuota per 50 lagu.", unit: "lagu", def: 200, min: 50, max: 1000 },
	{ key: "sys_music_sync_days", group: "Musik", label: "Perbarui Perpustakaan Lagu tiap", hint: "Playlist sumber diambil ulang otomatis setelah selang ini (lagu baru masuk, video yang dihapus/diblokir disembunyikan). Data lagu juga disegarkan paling lambat 25 hari sesuai aturan YouTube.", unit: "hari", def: 7, min: 1, max: 30 },
	{ key: "sys_music_played_show", group: "Musik", label: "Jumlah lagu di tab Sudah Diputar", hint: "Banyaknya lagu terakhir diputar (semua akun) yang ditampilkan di tab Sudah Diputar menu Musik.", unit: "lagu", def: 100, min: 20, max: 500 },
	{ key: "sys_music_library_max", group: "Musik", label: "Maks. lagu di Perpustakaan", hint: "Bila lebih, lagu yang belum pernah diputar dan bukan dari playlist sumber dihapus mulai dari yang paling lama.", unit: "lagu", def: 20000, min: 1000, max: 100000 },
	{ key: "sys_update_countdown_sec", group: "Broadcast & Update", label: "Hitung mundur sebelum update otomatis", hint: "Setiap ada versi baru, semua panel yang terbuka menampilkan hitung mundur ini lalu memuat ulang sendiri. Panel menunggu sebentar bila user sedang mengetik atau mengirim data.", unit: "detik", def: 15, min: 3, max: 120 },
	{ key: "sys_broadcast_keep_days", group: "Broadcast & Update", label: "Simpan broadcast", hint: "Broadcast lebih lama dari ini hilang dari semua akun.", unit: "hari", def: 30, min: 1, max: 365 },
	{ key: "sys_broadcast_max_len", group: "Broadcast & Update", label: "Panjang maksimal broadcast", hint: "Batas jumlah huruf satu broadcast.", unit: "huruf", def: 1000, min: 100, max: 4000 },
	{ key: "sys_backup_enabled", group: "Backup", label: "Backup otomatis aktif", hint: "1 = cadangkan semua data panel ke Google Drive tiap hari (setelah disiapkan di Admin > Backup); 0 = hanya manual.", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_backup_hour", group: "Backup", label: "Jam backup otomatis (WIB)", hint: "Backup dimulai pada atau sesudah jam ini. Bila gagal dicoba lagi tiap jam, maksimal 3 kali sehari.", unit: "jam", def: 3, min: 0, max: 22 },
	{ key: "sys_backup_keep_days", group: "Backup", label: "Simpan file backup", hint: "File lebih lama dari ini dihapus dari Google Drive. 7 file terbaru selalu disimpan berapa pun umurnya.", unit: "hari", def: 30, min: 7, max: 365 },
	{ key: "sys_chat_enabled", group: "KD Chat", label: "KD Chat aktif", hint: "1 = tab Chat (pesan pribadi & grup) tampil di gelembung KD; 0 = dimatikan untuk semua akun, isi chat tidak dihapus.", unit: "1/0", def: 1, min: 0, max: 1 },
	{ key: "sys_chat_max_len", group: "KD Chat", label: "Panjang maksimal pesan chat", hint: "Batas jumlah huruf satu pesan.", unit: "huruf", def: 2000, min: 200, max: 8000 },
	{ key: "sys_chat_per_min", group: "KD Chat", label: "Batas pesan per akun per menit", hint: "Mencegah spam. Foto & video ikut dihitung.", unit: "pesan", def: 30, min: 5, max: 200 },
	{ key: "sys_chat_group_max", group: "KD Chat", label: "Maks. anggota grup", hint: "Batas anggota satu grup, termasuk pembuatnya.", unit: "orang", def: 100, min: 3, max: 300 },
	{ key: "sys_chat_image_mb", group: "KD Chat", label: "Ukuran maksimal foto", hint: "Foto biasanya diperkecil otomatis sebelum dikirim; batas ini terutama untuk GIF.", unit: "MB", def: 15, min: 1, max: 50 },
	{ key: "sys_chat_video_mb", group: "KD Chat", label: "Ukuran maksimal video", hint: "Video dikirim apa adanya. Makin besar makin cepat menghabiskan ruang penyimpanan.", unit: "MB", def: 50, min: 5, max: 200 },
	{ key: "sys_chat_file_mb", group: "KD Chat", label: "Ukuran maksimal dokumen", hint: "PDF, Word, Excel, PowerPoint, CSV, TXT, dan ZIP. Dokumen selalu diunduh, tidak dibuka di panel.", unit: "MB", def: 20, min: 1, max: 100 },
	{ key: "sys_chat_edit_hours", group: "KD Chat", label: "Batas waktu edit pesan", hint: "Pengirim bisa mengedit teks pesannya sampai sekian jam setelah dikirim; tanda \"diedit\" tampil untuk semua. 0 = edit dimatikan. Menghapus pesan tetap hanya admin.", unit: "jam", def: 48, min: 0, max: 720 },
	{ key: "sys_chat_voice_sec", group: "KD Chat", label: "Lama maksimal pesan suara", hint: "Rekaman berhenti sendiri saat mencapai batas ini.", unit: "detik", def: 300, min: 10, max: 1800 },
	{ key: "sys_chat_audit_min", group: "KD Chat", label: "Jeda catatan admin membaca chat", hint: "Admin yang membuka percakapan orang lain dicatat di Aktivitas. Percakapan yang sama dalam jeda ini cukup satu catatan.", unit: "menit", def: 10, min: 1, max: 1440 },
	{ key: "sys_chat_audit_days", group: "KD Chat", label: "Simpan catatan admin membaca chat", hint: "Lebih lama dari retensi log biasa, supaya kebocoran yang baru ketahuan belakangan masih bisa ditelusuri.", unit: "hari", def: 180, min: 30, max: 1095 },
	{ key: "sys_chat_storage_mb", group: "KD Chat", label: "Ruang penyimpanan foto & video", hint: "Bila penuh, foto/video PALING LAMA dihapus otomatis supaya yang baru muat (teks pesannya tetap ada). Paket gratis Cloudflare maksimal sekitar 5000 MB.", unit: "MB", def: 3000, min: 200, max: 9000 },
	{ key: "sys_chat_sticker_max", group: "KD Chat", label: "Stiker buatan sendiri per akun", hint: "Jumlah maksimal stiker di koleksi 'Stiker saya' tiap akun. Stiker yang sudah terkirim tetap ada walau dihapus dari koleksi.", unit: "stiker", def: 60, min: 5, max: 300 },
	{ key: "sys_chat_sticker_kb", group: "KD Chat", label: "Ukuran maksimal satu stiker", hint: "Stiker foto otomatis diperkecil ke 512×512 (WebP) sehingga biasanya jauh di bawah batas ini; batas ini terutama untuk stiker GIF bergerak.", unit: "KB", def: 700, min: 100, max: 3000 },
	{ key: "sys_chat_gif_cache_min", group: "KD Chat", label: "Cache hasil pencarian GIF", hint: "Hasil pencarian GIF (GIPHY) yang sama dipakai ulang untuk semua user selama N menit supaya jatah API hemat. 0 = tanpa cache.", unit: "menit", def: 60, min: 0, max: 1440 },
	{ key: "sys_chat_media_days", group: "KD Chat", label: "Simpan foto & video chat", hint: "Foto/video lebih lama dari ini dihapus otomatis tiap hari; teks pesannya tetap ada.", unit: "hari", def: 60, min: 1, max: 365 },
	{ key: "sys_chat_keep_days", group: "KD Chat", label: "Simpan pesan chat", hint: "Pesan lebih lama dari ini dihapus otomatis tiap hari beserta fotonya.", unit: "hari", def: 180, min: 7, max: 1095 },
	{ key: "sys_photo_enabled", group: "Foto Profil", label: "User boleh mengganti foto profil", hint: "1 = semua akun bisa memasang foto sendiri; 0 = hanya ADMIN (foto yang sudah ada tetap tampil).", unit: "1/0", def: 1, min: 0, max: 1 },
	{ key: "sys_push_enabled", group: "Notifikasi Perangkat", label: "Notifikasi di luar browser aktif", hint: "1 = user boleh mengaktifkan notifikasi Windows/HP untuk chat & broadcast; 0 = dimatikan untuk semua akun.", unit: "1/0", def: 1, min: 0, max: 1 },
	{ key: "sys_push_show_text", group: "Notifikasi Perangkat", label: "Tampilkan isi pesan di notifikasi", hint: "1 = isi pesan terlihat di notifikasi (juga di layar kunci HP); 0 = hanya nama pengirim.", unit: "1/0", def: 1, min: 0, max: 1 },
	{ key: "sys_log_retention_days", group: "Log & Retensi", label: "Simpan log aktivitas", hint: "Log lebih lama dari ini dihapus otomatis tiap hari.", unit: "hari", def: 7, min: 1, max: 90 },
	{ key: "sys_errorlog_days", group: "Log & Retensi", label: "Simpan log Error & Bug", hint: "Catatan di Admin > Error & Bug yang terakhir terjadinya lebih lama dari ini dihapus otomatis tiap hari.", unit: "hari", def: 14, min: 1, max: 60 },
	{ key: "sys_errorlog_max_rows", group: "Log & Retensi", label: "Batas baris log Error & Bug", hint: "Galat yang sama digabung jadi satu baris (dengan hitungan). Bila baris melebihi batas ini, yang paling lama (dan sudah Selesai/Diabaikan lebih dulu) dibuang.", unit: "baris", def: 500, min: 50, max: 5000 },
	{ key: "sys_health_cron_stale_min", group: "Log & Retensi", label: "Batas cron dianggap mati (penjaga panel)", hint: "Bila detak cron Cloudflare terakhir lebih lama dari ini, /health?deep=1 menyatakan GAGAL dan workflow GitHub 'Penjaga panel' mengirim peringatan Telegram. Cron normal berdetak tiap menit.", unit: "menit", def: 10, min: 3, max: 120 },
	{ key: "sys_errorlog_alert_gap_min", group: "Notifikasi Telegram Admin", label: "Jeda minimum pesan galat Error & Bug", hint: "Galat BARU (atau yang muncul lagi setelah ditandai Selesai) dikirim paling sering sekali per sekian menit. Galat lain yang muncul selama jeda TIDAK dibuang: dikumpulkan dan dikirim sebagai satu ringkasan begitu jeda lewat.", unit: "menit", def: 10, min: 5, max: 1440 },
	{ key: "sys_tgn_err_block", group: "Notifikasi Telegram Admin", label: "Kirim: galat yang menghambat user", hint: "Galat API / tampilan yang dialami user saat memakai panel. 1 = kirim ke grup Telegram Notifikasi Galat (Admin > Integrasi), 0 = mati (tetap tercatat di panel).", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_tgn_err_bg", group: "Notifikasi Telegram Admin", label: "Kirim: galat latar (cron, Toto, Auto Prediksi)", hint: "Galat proses otomatis yang berjalan sendiri, sekali per galat baru (galat yang sama tidak diulang sampai ditandai Selesai). 1 = kirim ke grup Telegram Notifikasi Galat (Admin > Integrasi), 0 = mati (tetap tercatat di panel).", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_tgn_autopost", group: "Notifikasi Telegram Admin", label: "Kirim: Auto Posting prediksi gagal", hint: "Sesi prediksi yang tetap GAGAL terkirim ke grup Telegram website setelah semua percobaan ulang habis, lengkap dengan website & alasannya. 1 = kirim ke grup Telegram Notifikasi Galat (Admin > Integrasi), 0 = mati (tetap tercatat di panel).", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_tgn_autoinput", group: "Notifikasi Telegram Admin", label: "Kirim: Auto Prediksi gagal (final)", hint: "Job Auto Prediksi yang tetap GAGAL setelah percobaan ulang otomatis habis (perlu input manual). 1 = kirim ke grup Telegram Notifikasi Galat (Admin > Integrasi), 0 = mati (tetap tercatat di panel).", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_tgn_toto", group: "Notifikasi Telegram Admin", label: "Kirim: Toto Macau gagal / beda angka", hint: "Draw Toto Macau/5D yang GAGAL dikirim ke Panel-Z setelah percobaan habis, atau angka Panel-Z BEDA dengan admin. 1 = kirim ke grup Telegram Notifikasi Galat (Admin > Integrasi), 0 = mati (tetap tercatat di panel).", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_tgn_channel", group: "Notifikasi Telegram Admin", label: "Kirim: channel Telegram berhenti posting", hint: "Posting otomatis ke channel Telegram berhenti karena galat konfigurasi (token, Chat ID, izin admin). Sekali per jenis galat per hari. 1 = kirim ke grup Telegram Notifikasi Galat (Admin > Integrasi), 0 = mati (tetap tercatat di panel).", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_tgn_pwreset", group: "Notifikasi Telegram Admin", label: "Kirim: permintaan Lupa Password", hint: "User menekan Lupa Password di halaman login. 1 = kabarkan ke grup Telegram Notifikasi Galat (Admin > Integrasi), 0 = mati (tetap tampil di Admin > Users).", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_tgn_security", group: "Notifikasi Telegram Admin", label: "Kirim: peringatan keamanan login", hint: "Token sesi dipakai dari perangkat/negara/jaringan lain (dicabut otomatis) atau login dari perangkat baru. 1 = kabarkan ke grup Telegram Notifikasi Galat, 0 = mati (tetap tercatat di Log Aktivitas, aksi KEAMANAN).", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_tgn_daily", group: "Notifikasi Telegram Admin", label: "Kirim: laporan harian", hint: "Ringkasan KEMARIN: Auto Posting prediksi, Auto Prediksi, Toto Macau, posting channel, dan Error & Bug. 1 = kirim ke grup Telegram Notifikasi Galat (Admin > Integrasi), 0 = mati (tetap tercatat di panel).", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_tgn_daily_hour", group: "Notifikasi Telegram Admin", label: "Jam laporan harian", hint: "Laporan harian (ringkasan hari KEMARIN 00:00-23:59) dikirim sekali sehari pada pemeriksaan pertama (tiap 5 menit) setelah jam ini (WIB). 0 = tepat lewat tengah malam (±00:00-00:05), begitu hari sebelumnya selesai.", unit: "jam WIB", def: 0, min: 0, max: 23 },
	{ key: "sys_tgch_daily_cap", group: "Channel Telegram", label: "Batas posting channel Telegram per hari", hint: "Jumlah maksimum artikel yang diposting otomatis ke channel Telegram dalam sehari (WIB). Melebihi ini, sisanya menunggu besok. Dengan jeda 5 menit maksimum hanya 288 per hari, jadi bawaan 500 praktis berarti tanpa batas harian.", unit: "artikel", def: 500, min: 1, max: 1000 },
	{ key: "sys_tgch_gap_min", group: "Channel Telegram", label: "Jeda antar posting channel Telegram", hint: "Jarak minimum antara dua posting otomatis ke channel (supaya tidak membanjiri pengikut). Pengecekan berjalan tiap 5 menit.", unit: "menit", def: 5, min: 5, max: 240 },
	{ key: "sys_tgch_max_age_h", group: "Channel Telegram", label: "Umur maksimum artikel yang diposting ke channel", hint: "Hanya artikel yang tayang di web berita dalam sekian jam terakhir yang diposting ke channel. Mencegah arsip lama membanjiri channel saat fitur baru dinyalakan.", unit: "jam", def: 24, min: 1, max: 168 },
	{ key: "sys_livechat_burst_reset_sec", group: "Live Chat Bot", label: "Jeda antar rentetan pesan (bot)", hint: "Bot membalas SATU kali per rentetan pesan member. Rentetan dianggap selesai bila member diam selama ini; setelah itu balasan berikutnya boleh. Berlaku untuk skrip bot yang dipasang ulang / dimuat ulang.", unit: "detik", def: 90, min: 30, max: 600 },
	{ key: "sys_livechat_grace_sec", group: "Live Chat Bot", label: "Toleransi member baru chat 1x (bot)", hint: "Member yang baru chat sekali belum dianggap spam: bot menunggu sekian detik sebelum membalas.", unit: "detik", def: 30, min: 5, max: 300 },
	{ key: "sys_livechat_stale_min", group: "Live Chat Bot", label: "Batas sinkron bot dianggap mati", hint: "Menu Sesi Chat memberi peringatan bila userscript/bot di tab DayLiveChat belum menyinkronkan data lebih lama dari ini (tab tertutup, bot dimatikan, atau login CS habis). Daftar sesi bisa usang dan bot tidak membalas selama itu.", unit: "menit", def: 3, min: 1, max: 60 },
	{ key: "sys_livechat_prune_hours", group: "Live Chat Bot", label: "Buang sesi chat yang tidak disinkron", hint: "Sesi di menu Sesi Chat yang tidak disinkron bot lebih lama dari ini dibuang otomatis (bot mati / tab DayLiveChat tertutup / kunci lama). Muncul lagi sendiri begitu bot menyinkron.", unit: "jam", def: 6, min: 1, max: 168 },
	{ key: "sys_catchup_minutes", group: "Auto Posting Prediksi", label: "Toleransi susulan sesi", hint: "Sesi yang terlewat masih dikirim selama selisih waktunya tidak melebihi ini.", unit: "menit", def: 25, min: 5, max: 120 },
	{ key: "sys_auto_input_history_days", group: "Auto Prediksi (Input Otomatis)", label: "Riwayat Auto Prediksi disimpan", hint: "Menu Auto Prediksi menampilkan semua job & catatan Auto Check Toto Macau selama N hari terakhir (tidak dibatasi 30 baris). Data yang lebih lama dihapus otomatis tiap hari (job yang masih berjalan tidak disentuh).", unit: "hari", def: 7, min: 1, max: 30 },
	{ key: "sys_auto_input_retry_max", group: "Auto Prediksi (Input Otomatis)", label: "Percobaan ulang otomatis", hint: "Job Auto Prediksi yang GAGAL dicoba ulang otomatis sebanyak ini (tanpa klik user). 0 = mati. Angka yang sudah masuk tidak pernah diinput dobel; hanya Hitung yang dilanjutkan.", unit: "kali", def: 2, min: 0, max: 5 },
	{ key: "sys_send_wait_auto_sec", group: "Auto Prediksi (Input Otomatis)", label: "KIRIM SEMUA: tunggu Auto Prediksi maks.", hint: "Urutan KIRIM SEMUA: Panel-Z -> Auto Prediksi (input angka -> Hitung -> baca Total menu Prediksi) -> Telegram/LinkTree. Bila tahap Auto Prediksi belum selesai sampai batas ini, Telegram/LinkTree tetap dikirim (Auto Prediksi lanjut di latar dan hasilnya tetap tercatat).", unit: "detik", def: 90, min: 10, max: 240 },
	{ key: "sys_auto_input_midnight_grace_h", group: "Auto Prediksi (Input Otomatis)", label: "Toleransi tanggal lewat tengah malam", hint: "Result yang diundi menjelang/lewat tengah malam WIB (mis. MONTANA) bertanggal undian (24), sedangkan form Nomor Keluar admin sudah tanggal berikutnya (25). Sampai jam ini (WIB) setelah tengah malam, tanggal form = tanggal result + 1 hari tetap diinput otomatis (periode tetap harus berurutan). 0 = mati (tanggal harus persis sama).", unit: "jam", def: 6, min: 0, max: 12 },
	{ key: "sys_auto_input_retry_gap_min", group: "Auto Prediksi (Input Otomatis)", label: "Jeda antar percobaan ulang", hint: "Jarak waktu dari gagal terakhir sampai dicoba lagi (cron berjalan tiap menit).", unit: "menit", def: 2, min: 1, max: 30 },
	{ key: "sys_agent_poll_sec", group: "Auto Prediksi (Input Otomatis)", label: "Agen laptop: jeda tanya job", hint: "Jalur Kedua lewat Laptop kantor: agen di laptop menanyakan job Auto Prediksi baru ke panel tiap N detik. Lebih kecil = lebih cepat dijalankan, tapi lebih banyak permintaan ke panel.", unit: "detik", def: 10, min: 5, max: 120 },
	{ key: "sys_agent_toto_poll_sec", group: "Auto Prediksi (Input Otomatis)", label: "Agen laptop: jeda cek Toto Macau", hint: "Jalur Kedua lewat Laptop kantor: agen menanyakan website Toto Macau yang perlu dibaca tiap N detik (waktu baca sebenarnya tetap diatur jadwal Auto Check Toto Macau).", unit: "detik", def: 60, min: 20, max: 900 },
	{ key: "sys_agent_offline_sec", group: "Auto Prediksi (Input Otomatis)", label: "Agen laptop dianggap OFFLINE setelah", hint: "Menu Auto Prediksi menandai agen laptop OFFLINE (dan memberi peringatan) bila agen tidak menghubungi panel lebih lama dari ini: laptop mati/tidur, internet kantor putus, atau jendela agen ditutup.", unit: "detik", def: 90, min: 30, max: 1800 },
	{ key: "sys_totomacau_mode", group: "Auto Check Toto Macau", label: "Mode Auto Check Toto Macau", hint: "0 = mati, 1 = hanya baca admin & bandingkan dengan Panel-Z (tidak mengirim), 2 = otomatis mengisi baris Panel-Z (pasaran + tanggal yang sama) yang kosong/xxxx, dan (bila 'Koreksi angka berbeda' = 1) memperbaiki angka yang berbeda dari admin.", unit: "0/1/2", def: 1, min: 0, max: 2 },
	{ key: "sys_totomacau_correct", group: "Auto Check Toto Macau", label: "Koreksi angka berbeda (mode 2)", hint: "1 = angka admin dianggap benar: bila baris Panel-Z sudah berisi angka yang BERBEDA (hasil input manual/auto yang salah), otomatis diperbaiki ke angka admin; angka lama dicatat di log. 0 = angka berbeda tidak ditimpa (hanya ditandai BEDA ANGKA + peringatan). Hanya berlaku di mode 2.", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_totomacau_lookback_days", group: "Auto Check Toto Macau", label: "Periksa angka admin sampai (hari)", hint: "Auto Check membaca halaman admin (tombol [ >> ]) mundur sebanyak hari ini dari hari ini, lalu mencocokkan & memperbaiki baris Panel-Z di rentang itu. Pemilik menetapkan maksimal 4 hari ke belakang (baris lebih lama tidak diperiksa/diisi lagi); nilai lama yang lebih besar otomatis dibatasi ke 4.", unit: "hari", def: 4, min: 1, max: 4 },
	{ key: "sys_totomacau_max_correct", group: "Auto Check Toto Macau", label: "Batas koreksi massal per putaran", hint: "Bila angka Panel-Z yang BERBEDA dari admin dalam satu putaran lebih banyak dari ini, kemungkinan pemetaan tanggal/pasaran yang keliru (bukan salah ketik): koreksi otomatis ditahan, baris ditandai BEDA ANGKA, dan muncul peringatan. Naikkan hanya bila memang banyak angka salah.", unit: "baris", def: 10, min: 1, max: 100 },
	{ key: "sys_totomacau_before_min", group: "Auto Check Toto Macau", label: "Pemicu aktif sebelum jam draw", hint: "Pemicu otomatis mulai hidup sekian menit SEBELUM jam draw Toto Macau / Macao 5D (00, 13, 15, 16, 19, 21, 22, 23 WIB). Di luar jendela draw pemicu tidak aktif (lihat 'Jeda di luar jam draw').", unit: "menit", def: 2, min: 0, max: 60 },
	{ key: "sys_totomacau_after_min", group: "Auto Check Toto Macau", label: "Pemicu tetap aktif sesudah jam draw", hint: "Pemicu tetap hidup sekian menit SESUDAH jam draw, supaya angka yang diketik admin agak terlambat tetap tertangkap. Makin besar = makin lama aktif tiap draw.", unit: "menit", def: 45, min: 5, max: 180 },
	{ key: "sys_totomacau_fast_min", group: "Auto Check Toto Macau", label: "Jeda pemeriksaan saat aktif", hint: "Selama jendela draw (atau ada baris yang masih menunggu/gagal), pemeriksaan diulang tiap sekian menit.", unit: "menit", def: 3, min: 1, max: 15 },
	{ key: "sys_totomacau_idle_min", group: "Auto Check Toto Macau", label: "Jeda di luar jam draw (0 = mati)", hint: "0 = pemicu TIDAK aktif di luar jendela draw (hemat; baris yang masih menunggu/gagal tetap dipantau tiap 'Jeda saat aktif'). Isi mis. 60 bila ingin sapuan rutin tiap jam sebagai jaring pengaman angka yang diketik sangat terlambat.", unit: "menit", def: 0, min: 0, max: 240 },
	{ key: "sys_pw_min_len", group: "Keamanan Login", label: "Panjang minimal password", hint: "Berlaku saat user membuat/mengganti password sendiri (login pertama, Ganti Password). Password lama yang sudah ada tidak dipaksa berubah.", unit: "huruf", def: 10, min: 8, max: 64 },
	{ key: "sys_pw_temp_hours", group: "Keamanan Login", label: "Masa berlaku password sementara", hint: "Password sementara dari admin (akun baru / Reset Password) hanya bisa dipakai login selama ini; lewat batas = minta admin reset lagi. Sesudah login user wajib membuat password sendiri.", unit: "jam", def: 24, min: 1, max: 168 },
	{ key: "sys_pw_reset_per_hour", group: "Keamanan Login", label: "Batas permintaan Lupa Password", hint: "Maksimal permintaan Lupa Password dari satu jaringan (IP) per jam. Lebih dari itu diabaikan diam-diam supaya admin tidak dibanjiri.", unit: "kali", def: 5, min: 1, max: 50 },
	{ key: "sys_login_max_fails", group: "Keamanan Login", label: "Batas salah password", hint: "Akun dikunci sementara setelah salah sebanyak ini berturut-turut.", unit: "kali", def: 5, min: 3, max: 20 },
	{ key: "sys_login_lock_minutes", group: "Keamanan Login", label: "Lama akun terkunci", hint: "Berlaku setelah batas salah password tercapai.", unit: "menit", def: 10, min: 1, max: 120 },
	{ key: "sys_session_ttl_days", group: "Sesi Login", label: "Masa berlaku sesi", hint: "Hanya berlaku untuk sesi BARU (sesi yang sudah ada tidak berubah).", unit: "hari", def: 21, min: 1, max: 60 },
	{ key: "sys_max_sessions", group: "Sesi Login", label: "Maks. sesi per user", hint: "Sesi terlama dicabut bila user punya lebih dari ini.", unit: "sesi", def: 30, min: 1, max: 100 },
	{ key: "sys_session_idle_hours", group: "Sesi Login", label: "Sesi berakhir bila tidak dipakai", hint: "Sesi yang sama sekali tidak dipakai (panel tertutup) selama ini berakhir sendiri dan harus login ulang. Panel yang masih terbuka tidak terkena. 0 = mati.", unit: "jam", def: 24, min: 0, max: 720 },
	{ key: "sys_sec_lock_country", group: "Sesi Login", label: "Kunci sesi ke negara login", hint: "1 = token yang tiba-tiba dipakai dari negara lain (mis. proxy luar negeri) langsung dicabut + admin dikabari. 0 = mati.", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_sec_lock_network", group: "Sesi Login", label: "Kunci sesi ke jaringan internet login", hint: "1 = sesi dicabut bila dipakai dari penyedia internet lain (ASN) daripada saat login -- menangkal token curian yang dipakai lewat proxy. Pindah dari WiFi kantor ke data HP = login ulang. 0 = mati.", unit: "0/1", def: 1, min: 0, max: 1 },
	{ key: "sys_sec_lock_ip", group: "Sesi Login", label: "Kunci sesi ke alamat IP login", hint: "1 = paling ketat: IP berubah sedikit pun = login ulang (cocok hanya untuk kantor dengan IP tetap). 0 = mati (bawaan).", unit: "0/1", def: 0, min: 0, max: 1 },
	{ key: "sys_invest_limit_2d", group: "AutoCheck Invest (default)", label: "Batas line 2D", hint: "Default untuk user yang belum mengisi sendiri di menu AutoCheck Invest.", unit: "line", def: 20, min: 1, max: 100000 },
	{ key: "sys_invest_limit_3d", group: "AutoCheck Invest (default)", label: "Batas line 3D", hint: "Default untuk user yang belum mengisi sendiri.", unit: "line", def: 250, min: 1, max: 100000 },
	{ key: "sys_invest_limit_4d", group: "AutoCheck Invest (default)", label: "Batas line 4D", hint: "Default untuk user yang belum mengisi sendiri.", unit: "line", def: 1296, min: 1, max: 100000 },
	{ key: "sys_slot_guard_hours", group: "Auto Posting Prediksi", label: "Masa kunci sesi terkirim", hint: "Setelah sesi terkirim/diblokir, sesi itu dikunci selama ini supaya tidak terkirim dobel. Jangan terlalu pendek.", unit: "jam", def: 6, min: 1, max: 24 },
	{ key: "sys_slot_max_attempts", group: "Auto Posting Prediksi", label: "Maks. percobaan sesi gagal", hint: "Setelah gagal sebanyak ini berturut-turut, sesi dikunci dan tidak dicoba lagi hari itu.", unit: "kali", def: 3, min: 1, max: 10 },
	{ key: "sys_autopost_lock_seconds", group: "Auto Posting Prediksi", label: "Kunci anti-tumpang-tindih", hint: "Lama kunci saat satu putaran auto-posting berjalan (mencegah dua putaran sekaligus).", unit: "detik", def: 180, min: 60, max: 600 },
	{ key: "sys_ip_fail_window_min", group: "Keamanan Login", label: "Jendela hitung salah login per IP", hint: "Percobaan login gagal dari satu IP dihitung dalam rentang ini.", unit: "menit", def: 15, min: 5, max: 120 },
	{ key: "sys_ip_max_fails", group: "Keamanan Login", label: "Batas salah login per IP", hint: "IP diblokir sementara bila gagal login sebanyak ini dalam jendela di atas (longgar: satu IP kantor dipakai banyak operator).", unit: "kali", def: 30, min: 5, max: 200 },
	{ key: "sys_lap_stale_pending_min", group: "Laporan Harian (Tarik Data)", label: "Job dianggap gagal start", hint: "Job 'menunggu' yang tidak bergerak selama ini ditandai gagal (GitHub Actions gagal start, atau agen laptop kantor tidak mengambil job Lap Admin).", unit: "menit", def: 15, min: 5, max: 120 },
	{ key: "sys_lap_stale_running_min", group: "Laporan Harian (Tarik Data)", label: "Job dianggap macet", hint: "Job 'berjalan' tanpa kabar selama ini ditandai gagal. Sebaiknya lebih besar dari batas gagal start.", unit: "menit", def: 25, min: 5, max: 120 },
	{ key: "sys_lap_dup_job_min", group: "Laporan Harian (Tarik Data)", label: "Cegah job ganda", hint: "Klik TARIK DATA lagi dalam rentang ini memakai job yang masih berjalan, bukan membuat job baru.", unit: "menit", def: 30, min: 5, max: 120 },
	{ key: "sys_fetch_timeout_sec", group: "Jaringan & Cache", label: "Batas tunggu panggilan keluar", hint: "Panggilan ke situs luar (Telegram, Panel-Z, berita, GitHub, dll) yang lebih lama dari ini dibatalkan.", unit: "detik", def: 25, min: 5, max: 60 },
	{ key: "sys_api_timeout_sec", group: "Jaringan & Cache", label: "Batas tunggu permintaan panel", hint: "Permintaan panel (menu, login, tombol) yang menggantung lebih lama dari ini dijawab dengan pesan galat yang jelas, dicatat di Admin > Error & Bug, dan dikabarkan ke Telegram admin -- bukan 'Memuat…' tanpa akhir. Prosesnya tetap diselesaikan di belakang. Harus lebih besar dari proses terlama (tarik laporan / proses BOT).", unit: "detik", def: 100, min: 30, max: 170 },
	{ key: "sys_news_public_cache_sec", group: "Jaringan & Cache", label: "Cache daftar berita publik", hint: "Daftar berita di halaman publik di-cache sebentar supaya ringan. 0 = tanpa cache.", unit: "detik", def: 60, min: 0, max: 3600 },
	{ key: "sys_news_ext_fetch_budget", group: "Bot News", label: "Tarikan sumber luar per putaran", hint: "Batas tarikan feed/redirect eksternal tiap putaran cron (menjaga batas 50 subrequest Cloudflare).", unit: "tarikan", def: 14, min: 3, max: 25 },
	{ key: "sys_news_site_daily_cap", group: "Bot News", label: "Batas artikel situs sendiri per hari", hint: "Jumlah maksimum artikel baru yang tayang di Berita Terkini (situs sendiri) per hari WIB. Bawaan 0 = TANPA BATAS (situs diperbarui terus seperti biasa). Isi angka hanya bila sengaja ingin membatasi; setelah batas tercapai situs berhenti menerima artikel sampai 00:00 WIB. Tidak mengubah batas Blogger (daily_cap di BOT > Setting).", unit: "artikel", def: 0, min: 0, max: 500 },
	{ key: "sys_news_max_run_count", group: "Bot News", label: "Maks. artikel per klik manual", hint: "Batas jumlah artikel yang boleh dibuat dalam satu klik manual (tiap artikel memakai ±4-8 subrequest).", unit: "artikel", def: 5, min: 1, max: 10 },
	{ key: "sys_db1_probe_hours", group: "Bot News", label: "Uji ulang DB 1 saat kena kuota", hint: "Bila DB 1 (Turso utama, khusus BOT News) kena kuota/limit, semua proses otomatis BOT News (cron, pemicu workflow BOT NEWS turbo, posting channel) DIJEDA supaya tidak spam galat & run merah di GitHub Actions. DB 1 diuji lagi sekali tiap sekian jam; berhasil = BOT News langsung jalan lagi. Tombol PROSES manual di menu BOT langsung menguji tanpa menunggu.", unit: "jam", def: 24, min: 1, max: 168 },
	{ key: "sys_admin_chrome_ver", group: "Jaringan & Cache", label: "Versi Chrome pada permintaan ke admin website", hint: "Panel memperkenalkan diri ke admin website (Auto Prediksi/Toto Macau) sebagai Chrome versi ini. Samakan dengan versi Chrome yang Anda pakai login (lihat chrome://version). Bawaan 128 = perilaku lama. Hanya angka versi; tidak mengubah IP. DIABAIKAN bila 'Ikuti versi Chrome browser otomatis' = 1.", unit: "versi", def: 128, min: 100, max: 220 },
	{ key: "sys_admin_chrome_auto", group: "Jaringan & Cache", label: "Ikuti versi Chrome browser otomatis", hint: "1 = panel otomatis memakai versi Chrome dari browser yang Anda pakai login ke panel (dibaca dari User-Agent sesi login), jadi tidak perlu mengubah angka di atas tiap Chrome update. 0 = pakai angka 'Versi Chrome' di atas. Bila versi tidak terbaca (browser bukan Chrome), jatuh ke angka di atas.", unit: "0/1", def: 0, min: 0, max: 1 },
	{ key: "sys_dash_summary_ttl_sec", group: "Jaringan & Cache", label: "Cache ringkasan Aktivitas", hint: "Ringkasan di menu Aktivitas/Dashboard di-cache sebentar supaya database tidak dibebani. Lebih kecil = lebih real-time.", unit: "detik", def: 25, min: 5, max: 300 },
	{ key: "sys_dash_facet_ttl_sec", group: "Jaringan & Cache", label: "Cache pilihan filter Aktivitas", hint: "Daftar pilihan filter (user, aksi, website) di-cache selama ini.", unit: "detik", def: 60, min: 10, max: 600 },
	{ key: "sys_assistant_max_q", group: "Asisten KD", label: "Panjang pertanyaan maks.", hint: "Pertanyaan yang lebih panjang ditolak (menghemat token).", unit: "karakter", def: 600, min: 200, max: 2000 },
	{ key: "sys_assistant_enabled", group: "Asisten KD", label: "Asisten KD aktif", hint: "1 = widget chat bantuan tampil & menjawab; 0 = dimatikan.", unit: "1/0", def: 1, min: 0, max: 1 },
	{ key: "sys_assistant_per_hour", group: "Asisten KD", label: "Batas pertanyaan per user", hint: "Maks. pertanyaan per user tiap jam (menjaga kuota AI).", unit: "per jam", def: 40, min: 5, max: 500 },
	{ key: "sys_assistant_max_tokens", group: "Asisten KD", label: "Panjang jawaban maks.", hint: "Batas token jawaban asisten (lebih besar = lebih panjang & lebih boros).", unit: "token", def: 800, min: 200, max: 2000 },
];

const BY_KEY = new Map(SYS_SETTINGS.map((d) => [d.key, d]));
const TTL_MS = 15_000;
let cache: { at: number; map: Map<string, number> } | null = null;

export function clampSys(def: SysSettingDef, v: unknown): number {
	const n = Math.round(Number(v));
	if (!Number.isFinite(n)) return def.def;
	return Math.min(def.max, Math.max(def.min, n));
}

async function loadAll(env: Env): Promise<Map<string, number>> {
	if (cache && Date.now() - cache.at < TTL_MS) return cache.map;
	const map = new Map<string, number>();
	try {
		const rows = await env.DB.prepare(`SELECT key, value FROM settings WHERE key LIKE 'sys\\_%' ESCAPE '\\'`).all<{ key: string; value: string }>();
		for (const r of rows.results ?? []) {
			const d = BY_KEY.get(r.key);
			if (d && String(r.value ?? "").trim() !== "") map.set(r.key, clampSys(d, r.value));
		}
	} catch {
		/* tabel settings belum siap -> pakai default */
	}
	cache = { at: Date.now(), map };
	return map;
}

export async function getSys(env: Env, key: string): Promise<number> {
	const d = BY_KEY.get(key);
	if (!d) throw new Error("Pengaturan tidak dikenal: " + key);
	return (await loadAll(env)).get(key) ?? d.def;
}

/** Nilai dari cache saja, TANPA menyentuh database (untuk batas waktu: database yang menggantung tidak boleh ikut
 *  menggantungkan batas waktunya sendiri). Cache kosong -> nilai bawaan. */
export function getSysCached(key: string): number {
	const d = BY_KEY.get(key);
	if (!d) throw new Error("Pengaturan tidak dikenal: " + key);
	return cache?.map.get(key) ?? d.def;
}

export async function getAllSys(env: Env): Promise<{ def: SysSettingDef; value: number }[]> {
	const m = await loadAll(env);
	return SYS_SETTINGS.map((def) => ({ def, value: m.get(def.key) ?? def.def }));
}

export async function saveSys(env: Env, values: Record<string, unknown>): Promise<string[]> {
	const changed: string[] = [];
	for (const d of SYS_SETTINGS) {
		if (!(d.key in values)) continue;
		const v = clampSys(d, values[d.key]);
		await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
			.bind(d.key, String(v))
			.run();
		changed.push(`${d.label}=${v}`);
	}
	cache = null;
	return changed;
}

export function resetSysCache(): void {
	cache = null;
}
