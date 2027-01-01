import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { checkLogin } from "../src/api/auth";
import { adminDeleteBroadcast, adminSendBroadcast, getBroadcasts, markBroadcastsRead, resetBroadcastFlag } from "../src/api/broadcast";
import { getLivePanelData } from "../src/api/live";
import { hashPassword } from "../src/lib/crypto";
import { openLiveSocket } from "../src/lib/hub";
import { resetSysCache } from "../src/lib/settings";
import { fakeEnv, fakeTurso } from "./helpers/fake-env";

// Broadcast: hanya ADMIN yang mengirim/menghapus (dijaga server), semua role membaca, tanda baca per akun.
let ctx: ReturnType<typeof fakeEnv>;
let pokes: string[];
let boss: string, ani: string, bot: string;
type Item = { id: number; text: string; important: boolean; read: boolean; readBy?: string[]; unreadBy?: string[] };
const list = async (t: string) => (await getBroadcasts(ctx.env, t)) as unknown as { canSend: boolean; items: Item[] };
const err = async (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);

beforeEach(async () => {
	ctx = fakeEnv();
	turso.current = fakeTurso();
	resetBroadcastFlag();
	resetSysCache();
	pokes = [];
	(ctx.env as unknown as Record<string, unknown>).HUB = {
		idFromName: (n: string) => n,
		get: () => ({ fetch: async (_u: string, init: { body: string }) => (pokes.push(init.body), Response.json({ sent: 2 })) }),
	};
	for (const [u, r] of [["Boss", "ADMIN"], ["Ani", "OPERATOR"], ["Bot", "BOT"]] as const)
		ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES (?, ?, ?, ?, 'AKTIF')`).run(u, u.toLowerCase(), await hashPassword("pw-123"), r);
	[boss, ani, bot] = await Promise.all(["Boss", "Ani", "Bot"].map(async (u) => ((await checkLogin(ctx.env, u, "pw-123", "")) as { sessionToken: string }).sessionToken));
});

describe("broadcast", () => {
	it("admin kirim -> semua role melihat + sinyal tanpa isi pesan", async () => {
		expect(await adminSendBroadcast(ctx.env, boss, "  Situs <b>X</b> maintenance\njam 10 ", true)).toMatchObject({ success: true, live: 2 });
		expect(pokes).toEqual(['{"t":"bc"}']);
		for (const t of [ani, bot]) {
			const r = await list(t);
			expect(r.canSend).toBe(false);
			expect(r.items).toHaveLength(1);
			expect(r.items[0]).toMatchObject({ text: "Situs <b>X</b> maintenance\njam 10", important: true, read: false });
			expect(r.items[0]).not.toHaveProperty("readBy"); // daftar pembaca hanya untuk admin
		}
		expect((await list(boss)).items[0].read).toBe(true); // pengirim tidak diberi tahu pesannya sendiri
	});

	it("selain admin ditolak server; sesi palsu ditolak", async () => {
		for (const t of [ani, bot]) {
			expect(await err(adminSendBroadcast(ctx.env, t, "halo", false))).not.toBe("");
			expect(await err(adminDeleteBroadcast(ctx.env, t, 1))).not.toBe("");
		}
		expect(await err(getBroadcasts(ctx.env, "dg_palsu"))).toMatch(/Sesi tidak valid/);
		expect(pokes).toEqual([]);
	});

	it("tanda baca per akun; admin melihat siapa sudah & belum", async () => {
		await adminSendBroadcast(ctx.env, boss, "satu", false);
		await adminSendBroadcast(ctx.env, boss, "dua", false);
		const first = (await list(ani)).items[1].id;
		await markBroadcastsRead(ctx.env, ani, first);
		await markBroadcastsRead(ctx.env, ani, first); // berulang: aman
		expect((await list(ani)).items.map((b) => b.read)).toEqual([false, true]); // yang lebih baru tidak ikut terbaca
		expect((await list(bot)).items.map((b) => b.read)).toEqual([false, false]);
		expect((await list(boss)).items[1]).toMatchObject({ readBy: ["Ani"], unreadBy: ["Bot"] });
		expect(await markBroadcastsRead(ctx.env, ani, "x")).toMatchObject({ success: false });
	});

	it("kosong, terlalu panjang, dan klik dua kali ditolak", async () => {
		expect(await adminSendBroadcast(ctx.env, boss, " \n ", false)).toMatchObject({ success: false });
		expect(await adminSendBroadcast(ctx.env, boss, "a".repeat(1001), false)).toMatchObject({ success: false });
		await adminSendBroadcast(ctx.env, boss, "sama", false);
		expect(await adminSendBroadcast(ctx.env, boss, "sama", false)).toMatchObject({ success: false });
		expect((await list(ani)).items).toHaveLength(1);
	});

	it("hapus hilang dari semua akun; lewat masa simpan ikut hilang", async () => {
		await adminSendBroadcast(ctx.env, boss, "satu", false);
		await adminSendBroadcast(ctx.env, boss, "dua", false);
		const [b2, b1] = (await list(boss)).items;
		expect(await adminDeleteBroadcast(ctx.env, boss, b2.id)).toMatchObject({ success: true });
		expect((await list(ani)).items.map((b) => b.text)).toEqual(["satu"]);
		turso.current!.raw.prepare(`UPDATE broadcast SET at = ? WHERE id = ?`).run(Date.now() - 31 * 86400e3, b1.id);
		expect((await list(ani)).items).toEqual([]);
	});

	it("sinyal real-time gagal tidak membatalkan broadcast", async () => {
		(ctx.env as unknown as Record<string, unknown>).HUB = { idFromName: () => "", get: () => ({ fetch: async () => { throw new Error("down"); } }) };
		expect(await adminSendBroadcast(ctx.env, boss, "tetap masuk", false)).toMatchObject({ success: true, live: 0 });
		expect((await list(ani)).items).toHaveLength(1);
	});

	it("/ws menolak tanpa sesi sah", async () => {
		const open = (h: Record<string, string>) => openLiveSocket(new Request("https://p/ws", { headers: h }), ctx.env);
		expect((await open({})).status).toBe(426);
		expect((await open({ upgrade: "websocket" })).status).toBe(401);
		expect((await open({ upgrade: "websocket", "sec-websocket-protocol": "kd, t.dg_palsu" })).status).toBe(401);
	});
});

describe("update otomatis", () => {
	it("tab lama (tanpa versi) dikunci supaya dimuat ulang; tab baru & admin tidak", async () => {
		const m = async (t: string, o: object) => ((await getLivePanelData(ctx.env, t, o)) as { maintenance: { enabled: boolean; message: string } }).maintenance;
		expect(await m(ani, {})).toMatchObject({ enabled: true, message: expect.stringContaining("Tekan F5") });
		expect((await m(ani, { v: "7a1479f84bc5" })).enabled).toBe(false);
		expect((await m(boss, {})).enabled).toBe(false);
		ctx.db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('maintenance','TRUE'), ('maintenance_message','Server pindah')`).run();
		expect(await m(ani, {})).toMatchObject({ enabled: true, message: "Server pindah" }); // maintenance asli tetap menang
	});
	it("sidik jari versi ditanam saat build dan /version.json tidak pernah di-cache", () => {
		const build = String(readFileSync("scripts/build-ui.mjs", "utf8"));
		expect(String(readFileSync("ui-src/Index.html", "utf8"))).toContain('<meta name="kd-build" content="__KD_BUILD__">');
		expect(build).toContain('"/version.json", "  Cache-Control: no-store"');
		// /version.json harus dilayani sebagai file statis (tanpa kuota Worker).
		expect(String(readFileSync("wrangler.jsonc", "utf8"))).not.toMatch(/run_worker_first[^\]]*version\.json/);
	});
});
