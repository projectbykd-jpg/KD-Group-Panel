// Endpoint AGEN LAPTOP (Jalur Kedua lewat laptop kantor) -- dipanggil program kd-agent di laptop, BUKAN browser.
//
// Auth: kunci agen per akun (lib/agent-key.ts), bukan sesi login. Username SELALU diambil dari kunci -- field `user` apa pun
// yang dikirim agen diabaikan, jadi satu kunci hanya bisa menyentuh job akunnya sendiri. Akun nonaktif/terkunci/tanpa menu
// Auto Prediksi ditolak walau kuncinya benar. IP laptop dicatat dari cf-connecting-ip (ditimpa server, tidak bisa dipalsukan).
//
// Logika bisnis TIDAK diduplikasi: agen memakai autoInputProxyNext/autoInputProxyDone dan totoProxyNext/totoProxyDone yang
// sama dengan runner GitHub, hanya tanpa proxy.
import { getUserProfile } from "../lib/db";
import { hasMenu } from "../lib/menus";
import { getSys } from "../lib/settings";
import { tsNow } from "../lib/time";
import { agentByKey, touchAgent, type AgentInfo } from "../lib/agent-key";
import { totoProxyDone, totoProxyNext } from "../lib/toto-macau";
import { autoInputProxyDone, autoInputProxyNext } from "./auto-input";

const BAD_KEY = "Kunci agen tidak valid atau sudah dicabut. Buat kunci baru di menu Auto Prediksi > Jalur Kedua (Laptop kantor), lalu hapus kd-agent.json di laptop dan jalankan ulang kd-agent.cmd.";

type Authed = { ok: true; agent: AgentInfo } | { ok: false; code: string; message: string };

async function auth(env: Env, key: string, ip: string, ver: string): Promise<Authed> {
	const agent = await agentByKey(env, key);
	if (!agent) return { ok: false, code: "bad_key", message: BAD_KEY };
	const p = await getUserProfile(env, agent.username);
	if (!p) return { ok: false, code: "bad_key", message: BAD_KEY };
	if (p.status !== "AKTIF") return { ok: false, code: "account", message: `Akun ${agent.username} sedang ${String(p.status || "NONAKTIF").toLowerCase()} — agen berhenti mengambil job.` };
	if (p.lockedUntil && p.lockedUntil > tsNow()) return { ok: false, code: "account", message: `Akun ${agent.username} terkunci sementara.` };
	if ((p.role !== "ADMIN" && p.role !== "OPERATOR") || !hasMenu(p, "auto-input")) {
		return { ok: false, code: "account", message: `Akun ${agent.username} tidak punya akses menu Auto Prediksi.` };
	}
	await touchAgent(env, agent, ip, ver);
	return { ok: true, agent };
}

async function pollCfg(env: Env) {
	const [pollSec, totoPollSec] = await Promise.all([getSys(env, "sys_agent_poll_sec"), getSys(env, "sys_agent_toto_poll_sec")]);
	return { pollSec, totoPollSec };
}

/** Agen minta SATU job Auto Prediksi berikutnya (QUEUED / due-retry / UJI / TOTALS) + jeda poll dari Pengaturan Sistem. */
export async function agentPoll(env: Env, key: string, ip: string, ver: string) {
	const a = await auth(env, key, ip, ver);
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	const next = await autoInputProxyNext(env, a.agent.username, { agent: true });
	return { ok: true, user: a.agent.username, ...(await pollCfg(env)), next };
}

/** Agen melaporkan hasil SATU job. Field `user` dari agen diabaikan -- pemilik job = pemilik kunci. */
export async function agentDone(env: Env, key: string, ip: string, ver: string, data: Record<string, unknown>) {
	const a = await auth(env, key, ip, ver);
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	return autoInputProxyDone(env, { ...data, user: a.agent.username });
}

/** Agen minta daftar website Toto Macau (Jalur Kedua) yang DUE sekarang -- jadwalnya tetap diatur Worker. */
export async function agentTotoNext(env: Env, key: string, ip: string, ver: string, force: boolean) {
	const a = await auth(env, key, ip, ver);
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	return totoProxyNext(env, a.agent.username, { agent: true, force });
}

/** Agen mengirim baris mentah admin Toto Macau satu website; Worker yang mencocokkan ke Panel-Z & menulis database. */
export async function agentTotoDone(env: Env, key: string, ip: string, ver: string, website: string, rows: unknown) {
	const a = await auth(env, key, ip, ver);
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	return totoProxyDone(env, { user: a.agent.username, website, rows });
}
