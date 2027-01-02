// Aturan password yang dibuat USER SENDIRI (login pertama & Ganti Password) + pembuat password sementara untuk admin.
// Sengaja tanpa aturan "wajib huruf besar/angka/simbol" dan tanpa ganti berkala (membuat orang memakai Nama01, Nama02):
// yang dinilai panjang, tidak mudah ditebak, dan tidak memuat username / nama website.
import { getSys } from "./settings";

const COMMON = new Set([
	"password", "password1", "password123", "passw0rd", "p@ssw0rd", "qwerty", "qwertyuiop", "qwerty123", "asdfghjkl", "zxcvbnm",
	"iloveyou", "admin", "admin123", "administrator", "welcome", "welcome1", "letmein", "monkey", "dragon", "football",
	"bismillah", "sayang", "sayangku", "rahasia", "rahasia123", "indonesia", "jakarta", "kdagent", "kdagent123", "kd-agent",
	"kdgroup", "kdgroup123", "operator", "operator123", "panel", "panel123", "user123", "test123", "abc123", "aaaaaa",
]);

const SEQS = ["0123456789012345678901234567890", "9876543210987654321098765432109", "abcdefghijklmnopqrstuvwxyz", "zyxwvutsrqponmlkjihgfedcba", "qwertyuiopasdfghjklzxcvbnm"];

/** Alasan password ditolak, atau "" bila boleh. minLen dari Admin > Pengaturan Sistem (sys_pw_min_len). */
export function passwordProblem(pw: string, minLen: number, ctx: { username?: string; websites?: string[] } = {}): string {
	const p = String(pw ?? "");
	if (p.length < minLen) return `Password minimal ${minLen} karakter.`;
	if (p.length > 128) return "Password maksimal 128 karakter.";
	if (/^\s|\s$/.test(p)) return "Password tidak boleh diawali/diakhiri spasi.";
	const lc = p.toLowerCase();
	if (COMMON.has(lc) || COMMON.has(lc.replace(/[0-9!@#._-]+$/, ""))) return "Password terlalu umum dan mudah ditebak. Pakai kalimat pendek yang hanya kamu tahu.";
	if (new Set(lc).size < 5) return "Password terlalu mudah ditebak (hurufnya hampir sama semua). Pakai lebih banyak huruf yang berbeda.";
	if (lc.length >= 6 && SEQS.some((s) => s.includes(lc))) return "Password berurutan (mis. 12345678 / abcdefgh) mudah ditebak.";
	const u = String(ctx.username ?? "").trim().toLowerCase();
	if (u.length >= 3 && lc.includes(u)) return "Password tidak boleh memuat username.";
	for (const w of ctx.websites ?? []) {
		const s = String(w ?? "").trim().toLowerCase();
		if (s.length >= 4 && lc.includes(s)) return "Password tidak boleh memuat nama website.";
	}
	return "";
}

export async function checkNewPassword(env: Env, pw: string, ctx: { username?: string; websites?: string[] } = {}): Promise<string> {
	return passwordProblem(pw, await getSys(env, "sys_pw_min_len"), ctx);
}

// Tanpa huruf yang mirip (0/O, 1/l/I) supaya mudah dibacakan admin lewat telepon/chat.
const ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";

/** Password sementara acak 12 karakter, format xxxx-xxxx-xxxx. Tidak pernah disimpan polos -- hanya hash-nya. */
export function makeTempPassword(): string {
	const out: string[] = [];
	const buf = new Uint8Array(64);
	while (out.length < 12) {
		crypto.getRandomValues(buf);
		for (const b of buf) {
			if (out.length >= 12) break;
			if (b < 256 - (256 % ALPHA.length)) out.push(ALPHA[b % ALPHA.length]); // tanpa bias modulo
		}
	}
	return `${out.slice(0, 4).join("")}-${out.slice(4, 8).join("")}-${out.slice(8).join("")}`;
}
