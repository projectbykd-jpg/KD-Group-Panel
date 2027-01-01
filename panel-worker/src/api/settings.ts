// Port setMaintenanceInternal_ dari PanelCore.gs.
import { requireSession } from "./auth";
import { getMaintenance } from "../lib/db";
import { MENU_KEYS, menuLabel, parseClosedMenus } from "../lib/menus";
import { logActivity } from "../lib/activity";
import { tsNow } from "../lib/time";

export async function setMaintenance(env: Env, token: string, enabled: boolean, message: string) {
	const session = await requireSession(env, token, { admin: true, ignoreMaintenance: true });
	const msg = String(message || "Panel sedang dalam pemeliharaan.");
	// UPSERT (bukan UPDATE): bila barisnya belum ada (DB baru / baris terhapus), UPDATE tidak berefek dan mode maintenance
	// diam-diam tidak pernah aktif padahal respons "sukses".
	const up = (k: string, v: string) =>
		env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(k, v);
	await env.DB.batch([
		up("maintenance", enabled ? "TRUE" : "FALSE"),
		up("maintenance_message", msg),
		up("updated_by", session.username),
		up("updated_at", tsNow()),
	]);
	await logActivity(
		env,
		session.username,
		"MODE MAINTENANCE",
		enabled ? "Diaktifkan" : "Dinonaktifkan",
		"BERHASIL",
		msg,
	);
	return getMaintenance(env);
}

// Tutup menu untuk SEMUA akun (operator DAN admin). Menu Admin & Dashboard tidak termasuk daftar, jadi admin tidak bisa mengunci dirinya sendiri
// dari tempat membukanya lagi. Kunci tak dikenal dibuang; daftar kosong = semua menu terbuka.
export async function getClosedMenus(env: Env, token: string) {
	await requireSession(env, token, { admin: true, ignoreMaintenance: true });
	const m = await getMaintenance(env);
	return { success: true, closedMenus: m.closedMenus, message: m.closedMessage, all: MENU_KEYS };
}

export async function setClosedMenus(env: Env, token: string, menus: unknown, message: string) {
	const session = await requireSession(env, token, { admin: true, ignoreMaintenance: true });
	const list = parseClosedMenus(JSON.stringify(Array.isArray(menus) ? menus.map(String) : []));
	const msg = list.length ? String(message ?? "").trim().slice(0, 300) : ""; // alasan hanya berarti bila ada menu yang ditutup
	const up = (k: string, v: string) =>
		env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(k, v);
	await env.DB.batch([
		up("closed_menus", list.length ? JSON.stringify(list) : ""),
		up("closed_menus_message", msg),
		up("updated_by", session.username),
		up("updated_at", tsNow()),
	]);
	await logActivity(
		env,
		session.username,
		"TUTUP MENU",
		list.length ? "Ditutup: " + list.map((k) => menuLabel(k)).join(", ") : "Semua menu dibuka",
		"BERHASIL",
		msg,
	);
	const m = await getMaintenance(env);
	return { success: true, closedMenus: m.closedMenus, message: m.closedMessage };
}
