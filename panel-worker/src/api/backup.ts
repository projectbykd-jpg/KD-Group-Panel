// Admin > Backup: menyiapkan & memantau backup otomatis ke Google Drive (lib/backup.ts). Semua aksi hanya untuk ADMIN.
import { logActivity } from "../lib/activity";
import { authUrl, checkDrive, connect, dispatchBackup, loadCfg, loadState, patchCfg, ready, setKey } from "../lib/backup";
import { botCfg } from "../lib/bot-news";
import { ghToken, loadIntegrations } from "../lib/integrations";
import { getSys } from "../lib/settings";
import { tsNow } from "../lib/time";
import { requireSession } from "./auth";

async function view(env: Env) {
	await loadIntegrations(env);
	const [c, s, on, hour, keep] = await Promise.all([loadCfg(env), loadState(env), getSys(env, "sys_backup_enabled"), getSys(env, "sys_backup_hour"), getSys(env, "sys_backup_keep_days")]);
	return {
		success: true, ready: ready(c), enabled: on === 1, hour, keep, gh: !!ghToken(env),
		client: c.clientId && c.clientSecret ? "…" + c.clientId.replace(/\.apps\.googleusercontent\.com$/, "").slice(-6) : "",
		connected: !!c.refresh, email: c.email, until: c.refreshUntil, folder: c.folder, fp: c.fp, keyAt: c.keyAt, testedAt: c.testedAt,
		busy: !!(s.run || s.pending), okAt: s.okAt, history: s.history.slice(0, 10),
	};
}

export async function adminBackup(env: Env, token: string, op: unknown, data: unknown) {
	const u = await requireSession(env, token, { admin: true });
	const d = (data ?? {}) as Record<string, unknown>, note = (t: string) => logActivity(env, u.username, "BACKUP", t, "BERHASIL");
	let message = "", url = "";
	if (op === "client") {
		let id = String(d.id ?? "").trim(), secret = String(d.secret ?? "").trim();
		if (d.blogger === true) { const b = await botCfg(env); id = b.blogger_client_id ?? ""; secret = b.blogger_client_secret ?? ""; if (!id || !secret) return { success: false, message: "Koneksi Blogger belum punya Client ID & Client Secret. Isi manual." }; }
		if (!/^[\w.-]{10,200}\.apps\.googleusercontent\.com$/.test(id) || !/^\S{10,200}$/.test(secret)) return { success: false, message: "Client ID harus berakhiran .apps.googleusercontent.com dan Client Secret wajib diisi." };
		await patchCfg(env, { clientId: id, clientSecret: secret, refresh: "", refreshUntil: "", email: "", folder: "" });
		await note("Client Google untuk backup disimpan");
		message = "Client Google tersimpan. Lanjut buka izin Google.";
	} else if (op === "auth") url = authUrl(await loadCfg(env));
	else if (op === "connect") {
		await connect(env, String(d.code ?? "").slice(0, 3000));
		await note("Google Drive dihubungkan untuk backup");
		try { message = `Terhubung ke Google Drive ${(await checkDrive(env)).cfg.email}.`; } catch (e) { message = "Izin tersimpan, tetapi: " + (e instanceof Error ? e.message : e); }
	} else if (op === "test") {
		const r = await checkDrive(env);
		message = `Google Drive ${r.cfg.email} siap${r.free === null ? "" : ` (sisa ruang ${(r.free / 1073741824).toFixed(1)} GB)`}.`;
	} else if (op === "key") {
		const c = await setKey(env, d.jwk);
		await note(`Kunci pemulihan backup dipasang (${c.fp})`);
		message = "Kunci pemulihan aktif. Simpan filenya di minimal dua tempat.";
	} else if (op === "now") {
		if (!ready(await loadCfg(env))) return { success: false, message: "Selesaikan dulu langkah 1 sampai 3." };
		await dispatchBackup(env, u.username);
		message = "Backup dimulai. Biasanya selesai dalam 2–5 menit.";
	} else if (op === "tested") {
		await patchCfg(env, { testedAt: tsNow() });
		await note("Uji pemulihan backup berhasil");
	} else if (op === "off") {
		await patchCfg(env, { refresh: "", refreshUntil: "", email: "", folder: "" });
		await note("Google Drive diputus dari backup");
		message = "Google Drive diputus. File backup yang sudah ada tetap di Drive Anda.";
	} else if (op !== "get") return { success: false, message: "Aksi tidak dikenal." };
	return { ...(await view(env)), message, url };
}
