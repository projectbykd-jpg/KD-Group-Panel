import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync }, gen: 0 }));
vi.mock("../src/lib/turso", async (orig) => ({ ...(await orig<typeof import("../src/lib/turso")>()), getTurso: () => turso.current!.d1, tursoGeneration: () => turso.gen }));

import { adminSaveUser } from "../src/api/admin";
import { adminDismissResetRequest, adminListResetRequests, adminResetPassword, changeMyPassword, requestPasswordReset } from "../src/api/account";
import { checkLogin, MUST_CHANGE_MSG, requireSession, resumeSession } from "../src/api/auth";
import { getBootstrapData } from "../src/api/dashboard";
import { hashPassword } from "../src/lib/crypto";
import { makeTempPassword, passwordProblem } from "../src/lib/password-policy";
import { seedNewUserSettings } from "../src/lib/account-setup";
import { ensureAutoInputTables } from "../src/lib/auto-input";
import { ensureLapAdminSiteTable } from "../src/lib/lap";
import { resetSysCache } from "../src/lib/settings";
import { fakeD1, fakeEnv } from "./helpers/fake-env";

let ctx: ReturnType<typeof fakeEnv>;
async function addUser(username: string, password: string, role = "OPERATOR", websites: string[] = []) {
	ctx.db
		.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status, websites) VALUES (?, ?, ?, ?, 'AKTIF', ?)`)
		.run(username, username.toLowerCase(), await hashPassword(password), role, JSON.stringify(websites));
}
type LoginRes = { success: boolean; sessionToken: string; mustChangePassword?: boolean; message?: string };
const login = async (u: string, p: string, ip = "") => (await checkLogin(ctx.env, u, p, ip)) as LoginRes;
const alive = async (token: string) => (await resumeSession(ctx.env, token)).success;
const trows = <T>(sql: string, ...a: (string | number)[]) => turso.current!.raw.prepare(sql).all(...a) as T[];

beforeEach(async () => {
	resetSysCache();
	turso.current = fakeD1([]);
	turso.gen++;
	ctx = fakeEnv();
	await addUser("Boss", "pw-boss", "ADMIN");
});

describe("aturan password buatan user", () => {
	it("menolak yang pendek, umum, berurutan, berulang, memuat username / website", () => {
		expect(passwordProblem("abc123", 10)).toMatch(/minimal 10/);
		expect(passwordProblem("password123", 10)).toMatch(/umum/);
		expect(passwordProblem("1234567890", 10)).toMatch(/berurutan|mudah/);
		expect(passwordProblem("aaaaaaaaaaab", 10)).toMatch(/hampir sama/);
		expect(passwordProblem("rudi-kopi-pagi", 10, { username: "Rudi" })).toMatch(/username/);
		expect(passwordProblem("hugotogel-pagi7", 10, { websites: ["HUGOTOGEL"] })).toMatch(/website/);
		expect(passwordProblem(" kopi pagi teras", 10)).toMatch(/spasi/);
		expect(passwordProblem("kopi pagi di teras 7", 10, { username: "Rudi", websites: ["HUGO"] })).toBe("");
	});
	it("password sementara acak, format xxxx-xxxx-xxxx, tanpa huruf mirip", () => {
		const a = makeTempPassword();
		expect(a).toMatch(/^[A-HJKMNP-Za-hjkmnp-z2-9]{4}-[A-HJKMNP-Za-hjkmnp-z2-9]{4}-[A-HJKMNP-Za-hjkmnp-z2-9]{4}$/);
		expect(new Set(Array.from({ length: 50 }, makeTempPassword)).size).toBe(50);
	});
});

describe("akun baru & wajib ganti password", () => {
	it("akun baru tanpa password -> password sementara sekali tampil; panel terkunci sampai user membuat password sendiri", async () => {
		const boss = (await login("Boss", "pw-boss")).sessionToken;
		const r = (await adminSaveUser(ctx.env, boss, { username: "Rudi", password: "", role: "OPERATOR", status: "AKTIF" })) as { tempPassword: string; tempHours: number };
		expect(r.tempPassword).toMatch(/^.{4}-.{4}-.{4}$/);
		expect(r.tempHours).toBe(24);
		const row = ctx.db.prepare(`SELECT password_hash, must_change_pw, pw_temp_until FROM users WHERE username='Rudi'`).get() as Record<string, string | number>;
		expect(String(row.password_hash)).not.toContain(r.tempPassword); // hanya hash
		expect(row.must_change_pw).toBe(1);

		const l = await login("Rudi", r.tempPassword);
		expect(l.success).toBe(true);
		expect(l.mustChangePassword).toBe(true);
		// semua fitur ditolak server (bukan cuma disembunyikan di layar) -- bootstrap/resume tetap jalan untuk membuka layarnya
		await expect(requireSession(ctx.env, l.sessionToken)).rejects.toThrow(MUST_CHANGE_MSG);
		expect(MUST_CHANGE_MSG).not.toMatch(/sesi|akun sedang/i); // panel tidak boleh mengira sesinya habis
		const b = (await getBootstrapData(ctx.env, l.sessionToken)) as { success: boolean; dashboard: unknown; profile: { mustChangePassword: boolean; pwMinLen: number } };
		expect(b.success).toBe(true);
		expect(b.dashboard).toBeNull();
		expect(b.profile.mustChangePassword).toBe(true);
		expect(b.profile.pwMinLen).toBe(10);

		const other = (await login("Rudi", r.tempPassword)).sessionToken; // perangkat lain
		expect((await changeMyPassword(ctx.env, l.sessionToken, "salah-salah", "kopi pagi di teras 7")).message).toMatch(/sementara salah/);
		expect((await changeMyPassword(ctx.env, l.sessionToken, r.tempPassword, "12345678901")).success).toBe(false);
		expect((await changeMyPassword(ctx.env, l.sessionToken, r.tempPassword, "rudi-ganteng-7")).message).toMatch(/username/);
		expect((await changeMyPassword(ctx.env, l.sessionToken, r.tempPassword, r.tempPassword)).success).toBe(false);
		const ok = await changeMyPassword(ctx.env, l.sessionToken, r.tempPassword, "kopi pagi di teras 7");
		expect(ok.success).toBe(true);
		await expect(requireSession(ctx.env, l.sessionToken)).resolves.toBeTruthy(); // perangkat ini tetap masuk
		expect(await alive(other)).toBe(false); // perangkat lain keluar
		expect((await login("Rudi", r.tempPassword)).success).toBe(false);
		const again = await login("Rudi", "kopi pagi di teras 7");
		expect(again.success).toBe(true);
		expect(again.mustChangePassword).toBe(false);
	});

	it("password sementara kedaluwarsa tidak bisa dipakai login", async () => {
		const boss = (await login("Boss", "pw-boss")).sessionToken;
		await adminSaveUser(ctx.env, boss, { username: "Sari", password: "sementara-1", role: "OPERATOR", status: "AKTIF" });
		ctx.db.prepare(`UPDATE users SET pw_temp_until = '2020-01-01 00:00:00' WHERE username='Sari'`).run();
		const l = await login("Sari", "sementara-1");
		expect(l.success).toBe(false);
		expect(l.message).toMatch(/kedaluwarsa/);
	});

	it("password sementara yang diketik admin minimal 8 karakter; edit akun orang lain + password = wajib ganti; akun admin sendiri = aturan biasa", async () => {
		const boss = (await login("Boss", "pw-boss")).sessionToken;
		await expect(adminSaveUser(ctx.env, boss, { username: "Tono", password: "pw1", role: "OPERATOR" })).rejects.toThrow(/minimal 8/);
		await addUser("Lama", "pw-lama");
		await adminSaveUser(ctx.env, boss, { originalUsername: "Lama", username: "Lama", password: "baru-sementara", role: "OPERATOR", status: "AKTIF" });
		expect((await login("Lama", "baru-sementara")).mustChangePassword).toBe(true);
		await expect(adminSaveUser(ctx.env, boss, { originalUsername: "Boss", username: "Boss", password: "pendek", role: "ADMIN", status: "AKTIF" })).rejects.toThrow(/minimal 10/);
		await adminSaveUser(ctx.env, boss, { originalUsername: "Boss", username: "Boss", password: "kopi-pagi-teras-7", role: "ADMIN", status: "AKTIF" });
		expect((await login("Boss", "kopi-pagi-teras-7")).mustChangePassword).toBe(false);
	});

	it("akun lama (sebelum fitur ini) tidak dipaksa ganti", async () => {
		await addUser("Veteran", "pw-vet");
		const l = await login("Veteran", "pw-vet");
		expect(l.mustChangePassword).toBe(false);
		await expect(requireSession(ctx.env, l.sessionToken)).resolves.toBeTruthy();
	});

	it("Ganti Password dari profil: password lama wajib benar; salah berkali-kali mengunci akun", async () => {
		await addUser("Dewi", "pw-dewi");
		const t = (await login("Dewi", "pw-dewi")).sessionToken;
		for (let i = 0; i < 4; i++) expect((await changeMyPassword(ctx.env, t, "tebak-" + i, "kopi pagi di teras 7")).success).toBe(false);
		const last = await changeMyPassword(ctx.env, t, "tebak-x", "kopi pagi di teras 7");
		expect(last.message).toMatch(/dikunci/);
		await expect(requireSession(ctx.env, t)).rejects.toThrow(/terkunci/);
	});
});

describe("Lupa Password lewat admin", () => {
	it("jawaban selalu sama (tidak membocorkan username), dibatasi per IP, admin mereset -> password sementara & sesi dicabut", async () => {
		await addUser("Rina", "pw-rina");
		const rinaTok = (await login("Rina", "pw-rina")).sessionToken;
		const a = await requestPasswordReset(ctx.env, "TidakAda", "", "1.1.1.1");
		const b = await requestPasswordReset(ctx.env, "rina", "ini Rina, telp 0812", "1.1.1.1");
		expect(a).toEqual(b);
		await requestPasswordReset(ctx.env, "Rina", "lagi", "1.1.1.1"); // tidak dobel
		const boss = (await login("Boss", "pw-boss")).sessionToken;
		let list = (await adminListResetRequests(ctx.env, boss)).requests;
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ username: "Rina", note: "lagi", ip: "1.1.1.1" });
		await expect(adminListResetRequests(ctx.env, rinaTok)).rejects.toThrow(/ADMIN/);

		// banjir dari satu IP: diabaikan diam-diam
		for (let i = 0; i < 8; i++) { await addUser("U" + i, "pw-x"); await requestPasswordReset(ctx.env, "U" + i, "", "9.9.9.9"); }
		const fromIp = ctx.db.prepare(`SELECT COUNT(*) n FROM pw_reset_request WHERE ip='9.9.9.9'`).get() as { n: number };
		expect(fromIp.n).toBe(5);

		expect((await adminResetPassword(ctx.env, boss, "Boss")).success).toBe(false); // akun sendiri -> Ganti Password
		const r = await adminResetPassword(ctx.env, boss, "rina");
		expect(r.success).toBe(true);
		expect(await alive(rinaTok)).toBe(false);
		expect((await login("Rina", "pw-rina")).success).toBe(false);
		expect((await login("Rina", r.tempPassword!)).mustChangePassword).toBe(true);
		list = (await adminListResetRequests(ctx.env, boss)).requests;
		expect(list.find((x) => x.username === "Rina")).toBeUndefined();
		const u0 = list.find((x) => x.username === "U0")!;
		expect((await adminDismissResetRequest(ctx.env, boss, u0.id)).success).toBe(true);
		expect((await adminDismissResetRequest(ctx.env, boss, u0.id)).success).toBe(false);
	});

	it("akun NONAKTIF tidak membuat permintaan", async () => {
		await addUser("Keluar", "pw-k");
		ctx.db.prepare(`UPDATE users SET status='NONAKTIF' WHERE username='Keluar'`).run();
		await requestPasswordReset(ctx.env, "Keluar", "", "2.2.2.2");
		const boss = (await login("Boss", "pw-boss")).sessionToken;
		expect((await adminListResetRequests(ctx.env, boss)).requests).toHaveLength(0);
	});
});

describe("pengaturan awal akun baru disalin dari akun dengan website yang sama", () => {
	async function seedSource() {
		await ensureAutoInputTables(ctx.env);
		await ensureLapAdminSiteTable(ctx.env);
		await addUser("Lama", "pw-lama", "OPERATOR", ["HUGO", "FOLA"]);
		await addUser("Lain", "pw-lain", "OPERATOR", ["XO"]);
		const t = turso.current!.raw;
		t.prepare(`INSERT INTO auto_input_proxy (username, enabled, scheme, host, port, proxy_user, proxy_pass, sites, lap_sites, updated_at) VALUES ('Lama', 1, 'http', '10.0.0.1', 8080, 'pu', 'pp', '["HUGO","FOLA"]', '["HUGO"]', '2027-01-01 00:00:00')`).run();
		t.prepare(`INSERT INTO auto_input_proxy (username, enabled, scheme, host, port, proxy_user, proxy_pass, sites, lap_sites, updated_at) VALUES ('Lain', 1, 'http', '10.9.9.9', 9090, '', '', '["XO"]', '[]', '2027-01-02 00:00:00')`).run();
		t.prepare(`INSERT INTO auto_input_session (username, website, base_url, phpsessid, updated_at) VALUES ('Lama', 'HUGO', 'https://adm.hugo', 'SESS1', '2027-01-01 00:00:00')`).run();
		t.prepare(`INSERT INTO auto_input_config (username, enabled, updated_at) VALUES ('Lama', 1, 'x')`).run();
		t.prepare(`INSERT INTO lap_admin_site (username, website, link_admin, cookie_admin, updated_at) VALUES ('Lama', 'HUGO', 'https://adm.hugo', 'C=1', '2027-01-01 00:00:00')`).run();
		t.prepare(`INSERT INTO lap_admin_site (username, website, link_admin, cookie_admin, updated_at) VALUES ('Lama', 'FOLA', 'https://adm.fola', 'C=2', '2027-01-01 00:00:00')`).run();
	}

	it("otomatis: hanya website akun baru; proxy disaring per website; saklar Auto Prediksi tidak ikut; sesudahnya berdiri sendiri", async () => {
		await seedSource();
		const boss = (await login("Boss", "pw-boss")).sessionToken;
		const r = (await adminSaveUser(ctx.env, boss, { username: "Baru", password: "", websites: "HUGO", role: "OPERATOR", status: "AKTIF" })) as { message: string };
		expect(r.message).toMatch(/Jalur Kedua dari Lama/);
		const px = trows<Record<string, unknown>>(`SELECT * FROM auto_input_proxy WHERE username='Baru'`)[0];
		expect(px).toMatchObject({ host: "10.0.0.1", port: 8080, proxy_pass: "pp", enabled: 1, sites: '["HUGO"]', lap_sites: '["HUGO"]' });
		expect(trows(`SELECT website FROM lap_admin_site WHERE username='Baru'`)).toEqual([{ website: "HUGO" }]);
		expect(trows(`SELECT phpsessid FROM auto_input_session WHERE username='Baru'`)).toEqual([{ phpsessid: "SESS1" }]);
		expect(trows(`SELECT * FROM auto_input_config WHERE username='Baru'`)).toEqual([]);
		// ubah punya akun baru -> akun lama tetap
		turso.current!.raw.prepare(`UPDATE auto_input_proxy SET host='10.1.1.1' WHERE username='Baru'`).run();
		expect(trows(`SELECT host FROM auto_input_proxy WHERE username='Lama'`)).toEqual([{ host: "10.0.0.1" }]);
	});

	it("website lain memakai proxy akun pemegang website itu; 'Jangan salin' = kosong", async () => {
		await seedSource();
		const x = await seedNewUserSettings(ctx.env, "BaruXO", ["XO"], "");
		expect(x.proxy).toBe("Lain");
		expect(trows(`SELECT host FROM auto_input_proxy WHERE username='BaruXO'`)).toEqual([{ host: "10.9.9.9" }]);
		const none = await seedNewUserSettings(ctx.env, "Kosong", ["HUGO"], "-");
		expect(none).toMatchObject({ proxy: "", lap: {}, session: {} });
		expect(trows(`SELECT * FROM auto_input_proxy WHERE username='Kosong'`)).toEqual([]);
	});

	it("proxy sumber hanya untuk website lain -> tidak disalin", async () => {
		await seedSource();
		await addUser("Cuma", "pw-c", "OPERATOR", ["ZZ"]);
		const r = await seedNewUserSettings(ctx.env, "BaruZZ", ["ZZ", "FOLA"], "Lain");
		expect(r.proxy).toBe("");
		expect(r.errors.filter((e) => !e.startsWith("lap_credentials"))).toEqual([]); // tabel lap_credentials tidak ada di Turso tiruan
	});
});
