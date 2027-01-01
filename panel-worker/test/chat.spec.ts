import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { checkLogin } from "../src/api/auth";
import { chatCreateGroup, chatDeleteConv, chatDeleteMessage, chatGroupUpdate, chatList, chatMediaRequest, chatMessages, chatOpenDm, chatPrune, chatRead, chatSend, chatUploadStart, resetChatFlag } from "../src/api/chat";
import { KB_FAQ, selectKnowledge } from "../src/lib/assistant-kb";
import { hashPassword } from "../src/lib/crypto";
import { MEDIA_CHUNK, MediaVault, parseRange, sniff } from "../src/lib/media-vault";
import { resetSysCache } from "../src/lib/settings";
import { fakeEnv, fakeTurso } from "./helpers/fake-env";

// KD Chat: izin dijaga server. Semua role chat & buat grup; hanya ADMIN menghapus & melihat semuanya; bukan anggota tidak bisa apa-apa.
let ctx: ReturnType<typeof fakeEnv>, vaultDb: DatabaseSync;
let pushes: { to: string[]; msg: { t: string; m?: { text: string } } }[];
const tok: Record<string, string> = {}, id: Record<string, number> = {};
type Any = Record<string, any>; // eslint-disable-line
const ok = async (p: Promise<unknown>) => { const r = (await p) as Any; expect(r.success, r.message).toBe(true); return r; };
const no = async (p: Promise<unknown>) => { const r = (await p.catch((e: Error) => ({ success: false, message: e.message }))) as Any; expect(r.success).toBe(false); return String(r.message); };
let n = 0;
const say = (who: string, conv: number, text: string, extra: Any = {}) => chatSend(ctx.env, tok[who], conv, { text, cid: "cid-uji-" + ++n, ...extra });
const list = (who: string, all = false) => ok(chatList(ctx.env, tok[who], all));
const setSys = (k: string, v: number) => { ctx.db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`).run(k, String(v)); resetSysCache(); };

beforeEach(async () => {
	ctx = fakeEnv();
	turso.current = fakeTurso();
	resetChatFlag();
	resetSysCache();
	pushes = [];
	vaultDb = new DatabaseSync(":memory:");
	const sql = { exec: (q: string, ...a: unknown[]) => {
		if (!a.length && /CREATE TABLE/.test(q)) return vaultDb.exec(q), [];
		const st = vaultDb.prepare(q), v = a.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : x)) as SQLInputValue[];
		return /^\s*SELECT/.test(q) ? st.all(...v) : (st.run(...v), []);
	} };
	const vault = new MediaVault({ storage: { sql } } as never);
	Object.assign(ctx.env as unknown as Any, {
		HUB: { idFromName: (x: string) => x, get: () => ({ fetch: async (u: string, init: { body: string }) => { if (u.endsWith("/online")) return Response.json([id.Ani]); const b = JSON.parse(init.body); pushes.push({ to: b.to, msg: JSON.parse(b.msg) }); return Response.json({ sent: 1 }); } }) },
		MEDIA: { idFromName: (x: string) => x, get: () => ({ fetch: (u: string, init?: RequestInit) => vault.fetch(new Request(u, init?.body ? ({ ...init, duplex: "half" } as RequestInit) : init)) }) },
	});
	for (const [u, r] of [["Boss", "ADMIN"], ["Ani", "OPERATOR"], ["Budi", "OPERATOR"], ["Cici", "OPERATOR"], ["Bot", "BOT"]] as const) {
		ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES (?, ?, ?, ?, 'AKTIF')`).run(u, u.toLowerCase(), await hashPassword("pw-123"), r);
		id[u] = Number((ctx.db.prepare(`SELECT id FROM users WHERE username = ?`).get(u) as { id: number }).id);
		tok[u] = ((await checkLogin(ctx.env, u, "pw-123", "")) as { sessionToken: string }).sessionToken;
	}
});

describe("chat pribadi", () => {
	it("satu percakapan per pasangan, terkirim hanya ke dua orang itu, hitungan belum dibaca & tanda baca", async () => {
		const c = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id;
		expect((await ok(chatOpenDm(ctx.env, tok.Budi, id.Ani))).id).toBe(c);
		const m = (await ok(say("Ani", c, " halo <b>Budi</b>\u0007 "))).m;
		expect(m.text).toBe("halo <b>Budi</b>");
		expect(pushes.at(-1)!.to).toHaveLength(2);
		expect((await list("Budi")).convs[0]).toMatchObject({ unread: 1, mine: true });
		expect((await list("Ani")).convs[0].unread).toBe(0);
		expect((await list("Cici")).convs).toEqual([]);
		await ok(chatRead(ctx.env, tok.Budi, c, 9999));
		expect((await list("Budi")).convs[0].unread).toBe(0);
		expect((await list("Ani")).convs[0].members.find((x: Any) => x.id === id.Budi).read).toBe(m.id);
	});

	it("bukan anggota: tidak bisa membaca, mengirim, menandai, atau mengunggah", async () => {
		const c = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id;
		await ok(say("Ani", c, "rahasia"));
		for (const p of [chatMessages(ctx.env, tok.Cici, c, 0), say("Cici", c, "x"), chatRead(ctx.env, tok.Cici, c, 1), chatUploadStart(ctx.env, tok.Cici, c, "image/png", 10)]) expect(await no(p)).toBe("Percakapan tidak ditemukan.");
		expect((await list("Cici", true)).convs).toEqual([]); // minta "semua" tanpa jadi admin: diabaikan
		await no(chatList(ctx.env, "dg_palsu", false));
	});

	it("isi pesan tidak dikirim ke sesi yang sudah dicabut / akun nonaktif, dan akun nonaktif tidak bisa di-chat", async () => {
		const c = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id;
		ctx.db.prepare(`DELETE FROM sessions WHERE username = 'Budi'`).run();
		await ok(say("Ani", c, "satu"));
		expect(pushes.at(-1)!.to).toHaveLength(1);
		ctx.db.prepare(`UPDATE users SET status = 'NONAKTIF' WHERE username = 'Budi'`).run();
		expect(await no(say("Ani", c, "dua"))).toMatch(/tidak aktif/);
	});

	it("ganti username tidak memutus chat", async () => {
		const c = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id;
		await ok(say("Budi", c, "sebelum"));
		ctx.db.prepare(`UPDATE users SET username = 'Budiman', username_lc = 'budiman' WHERE id = ?`).run(id.Budi);
		const r = await list("Ani");
		expect(r.convs[0].id).toBe(c);
		expect(r.users.find((u: Any) => u.id === id.Budi).name).toBe("Budiman");
	});

	it("kirim ulang dengan cid sama tidak dobel; batas panjang, kosong, dan per menit", async () => {
		const c = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id;
		const a = await ok(say("Ani", c, "x", { cid: "sama-sama-1" })), b = await ok(say("Ani", c, "x", { cid: "sama-sama-1" }));
		expect(b.m.id).toBe(a.m.id);
		expect(await no(say("Ani", c, "   "))).toMatch(/kosong/);
		expect(await no(say("Ani", c, "a".repeat(2001)))).toMatch(/terlalu panjang/);
		setSys("sys_chat_per_min", 5);
		for (let i = 0; i < 4; i++) await ok(say("Ani", c, "p" + i));
		expect(await no(say("Ani", c, "lagi"))).toMatch(/Terlalu banyak/);
	});

	it("riwayat panjang dimuat per halaman tanpa celah", async () => {
		setSys("sys_chat_per_min", 200);
		const c = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id;
		for (let i = 0; i < 95; i++) await ok(say("Ani", c, "n" + i));
		const got: string[] = [];
		for (let before = 0, more = true; more; ) { const r = await ok(chatMessages(ctx.env, tok.Budi, c, before)); got.unshift(...r.items.map((m: Any) => m.text)); more = r.more; before = r.items[0].id; }
		expect(got).toEqual(Array.from({ length: 95 }, (_, i) => "n" + i));
	});

	it("dimatikan admin: semua jalur menolak, daftar memberi tahu UI", async () => {
		setSys("sys_chat_enabled", 0);
		expect(await chatList(ctx.env, tok.Ani, false)).toEqual({ success: true, enabled: false });
		expect(await no(chatOpenDm(ctx.env, tok.Ani, id.Budi))).toMatch(/dimatikan/);
	});
});

describe("grup", () => {
	const make = async () => (await ok(chatCreateGroup(ctx.env, tok.Ani, "  Shift   Malam ", [id.Budi, id.Bot, 99999]))).id as number;
	it("dibuat user biasa; hanya pembuat/admin yang mengubah; yang dikeluarkan kehilangan akses", async () => {
		const g = await make();
		expect((await list("Bot")).convs[0]).toMatchObject({ name: "Shift Malam", group: true });
		for (const op of [["rename", "x"], ["add", [id.Cici]], ["remove", id.Bot]] as const) expect(await no(chatGroupUpdate(ctx.env, tok.Budi, g, op[0], op[1]))).toMatch(/Hanya pembuat grup/);
		await ok(chatGroupUpdate(ctx.env, tok.Boss, g, "rename", "Shift Pagi"));
		await ok(say("Ani", g, "halo"));
		await ok(chatGroupUpdate(ctx.env, tok.Ani, g, "add", [id.Cici]));
		expect((await list("Cici")).convs[0]).toMatchObject({ name: "Shift Pagi", unread: 0 });
		expect((await ok(chatMessages(ctx.env, tok.Cici, g, 0))).items.some((m: Any) => m.text === "halo")).toBe(true);
		await ok(chatGroupUpdate(ctx.env, tok.Ani, g, "remove", id.Budi));
		expect(await no(chatMessages(ctx.env, tok.Budi, g, 0))).toBe("Percakapan tidak ditemukan.");
		await ok(say("Ani", g, "tanpa budi"));
		expect(pushes.at(-1)!.to).toHaveLength(3);
		expect(await no(chatGroupUpdate(ctx.env, tok.Boss, g, "remove", id.Ani))).toMatch(/Pembuat grup/);
	});
	it("pembuat keluar -> anggota berikutnya jadi pembuat; batas anggota & nama wajib", async () => {
		const g = await make();
		await ok(chatGroupUpdate(ctx.env, tok.Ani, g, "leave", 0));
		expect((await list("Budi")).convs[0].members.filter((m: Any) => m.owner).map((m: Any) => m.id)).toEqual([id.Budi]);
		expect(await no(chatCreateGroup(ctx.env, tok.Ani, " ", [id.Budi]))).toMatch(/Nama grup/);
		expect(await no(chatCreateGroup(ctx.env, tok.Ani, "x", []))).toMatch(/minimal satu/);
		setSys("sys_chat_group_max", 3);
		expect(await no(chatCreateGroup(ctx.env, tok.Ani, "x", [id.Budi, id.Cici, id.Bot]))).toMatch(/maksimal 3/);
	});
});

describe("admin", () => {
	it("melihat semua percakapan tapi baca-saja; hanya admin yang menghapus; isi hilang dari database", async () => {
		const c = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id;
		const m = (await ok(say("Ani", c, "kata-sensitif"))).m;
		await ok(say("Budi", c, "jawab", { reply: m.id }));
		expect((await list("Boss")).convs).toEqual([]);
		expect((await list("Boss", true)).convs[0]).toMatchObject({ id: c, mine: false });
		expect((await ok(chatMessages(ctx.env, tok.Boss, c, 0))).items).toHaveLength(2);
		await ok(chatRead(ctx.env, tok.Boss, c, m.id));
		expect((await list("Ani", false)).convs[0].members).toHaveLength(2); // admin yang melihat tidak tercatat sebagai pembaca
		expect(await no(say("Boss", c, "x"))).toMatch(/bukan anggota/);
		for (const u of ["Ani", "Budi", "Bot"]) { expect(await no(chatDeleteMessage(ctx.env, tok[u], m.id))).toMatch(/ADMIN/); expect(await no(chatDeleteConv(ctx.env, tok[u], c))).not.toBe(""); }
		await ok(chatDeleteMessage(ctx.env, tok.Boss, m.id));
		const items = (await ok(chatMessages(ctx.env, tok.Budi, c, 0))).items;
		expect(items[0]).toMatchObject({ del: true, text: "" });
		expect(items[1].reply.text).toBe("Pesan dihapus");
		expect(JSON.stringify(turso.current!.raw.prepare(`SELECT * FROM chat_msg`).all()) + JSON.stringify(ctx.db.prepare(`SELECT * FROM activity_log`).all())).not.toContain("kata-sensitif");
		await ok(chatDeleteConv(ctx.env, tok.Boss, c));
		expect((await list("Ani")).convs).toEqual([]);
		expect(turso.current!.raw.prepare(`SELECT COUNT(*) AS n FROM chat_msg`).get()).toMatchObject({ n: 0 });
	});
});

describe("foto & video", () => {
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, ...new Array(40).fill(7)]);
	const put = (url: string, i: string | number, b: Uint8Array) => chatMediaRequest(new Request("https://p" + url + "&i=" + i, { method: "PUT", body: b as BodyInit, headers: { "content-length": String(b.length) } }), ctx.env);
	const dm = async () => (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id as number;

	it("unggah -> kirim; potongan kurang, isi palsu, jenis & ukuran salah ditolak; file tidak bisa dipakai di percakapan lain", async () => {
		const c = await dm(), c2 = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Cici))).id;
		expect(await no(chatUploadStart(ctx.env, tok.Ani, c, "image/svg+xml", 10))).toMatch(/tidak didukung/);
		expect(await no(chatUploadStart(ctx.env, tok.Ani, c, "video/mp4", 51 * 1048576))).toMatch(/maksimal 50 MB/);
		const u = await ok(chatUploadStart(ctx.env, tok.Ani, c, "image/png", PNG.length));
		expect(await no(say("Ani", c, "", { media: { id: u.id } }))).toMatch(/belum lengkap/);
		expect((await put(u.url, 0, PNG.slice(0, 20))).status).toBe(400);
		expect((await put(u.url, 1, PNG)).status).toBe(400);
		expect((await put(u.url.replace("/up?", "/up?").replace(/s=.{4}/, "s=0000"), 0, PNG)).status).toBe(403);
		expect((await put(u.url, 0, PNG)).status).toBe(200);
		expect(await no(say("Ani", c2, "", { media: { id: u.id } }))).toMatch(/belum lengkap/);
		const m = (await ok(say("Ani", c, "", { media: { id: u.id, w: 10, h: 5 } }))).m;
		expect(m.media).toMatchObject({ mime: "image/png", size: PNG.length, w: 10 });
		expect((await put(u.url, 0, PNG)).status).toBe(404); // sudah terkirim: isinya tidak bisa diganti diam-diam
		// tautan unggah tidak berlaku untuk melihat, dan sebaliknya
		expect((await chatMediaRequest(new Request("https://p" + u.url.replace("/chat/up", "/chat/m")), ctx.env)).status).toBe(403);
		const bad = await ok(chatUploadStart(ctx.env, tok.Ani, c, "image/jpeg", PNG.length));
		expect((await put(bad.url, 0, PNG)).status).toBe(415);
		await ok(chatDeleteMessage(ctx.env, tok.Boss, m.id));
		expect((vaultDb.prepare(`SELECT COUNT(*) AS n FROM chunk`).get() as Any).n).toBe(0);
	});

	it("penyimpanan penuh: yang paling lama dibuang; lewat masa simpan dibuang harian", async () => {
		const c = await dm();
		setSys("sys_chat_storage_mb", 200);
		vaultDb.prepare(`INSERT INTO media (id, conv, mime, size, chunks, done, at) VALUES ('tua', 1, 'video/mp4', ?, 1, 1, 1000), ('baru', 1, 'video/mp4', ?, 1, 1, ?)`).run(150 * 1048576, 40 * 1048576, Date.now());
		await ok(chatUploadStart(ctx.env, tok.Ani, c, "video/mp4", 30 * 1048576));
		expect(vaultDb.prepare(`SELECT id FROM media WHERE id IN ('tua', 'baru')`).all().map((r) => (r as Any).id)).toEqual(["baru"]);
		await ok(say("Ani", c, "lama"));
		await ok(say("Ani", c, "baru"));
		turso.current!.raw.prepare(`UPDATE chat_msg SET at = 1000 WHERE text = 'lama'`).run();
		vaultDb.prepare(`UPDATE media SET at = 1000 WHERE id = 'baru'`).run();
		await chatPrune(ctx.env);
		expect((await ok(chatMessages(ctx.env, tok.Budi, c, 0))).items.map((m: Any) => m.text)).toEqual(["baru"]);
		expect(vaultDb.prepare(`SELECT id FROM media WHERE id = 'baru'`).get()).toBeUndefined();
	});

	it("Range & pengenal jenis file", () => {
		expect(parseRange(null, 100)).toBeNull();
		expect(parseRange("bytes=0-", 100)).toEqual([0, 99]);
		expect(parseRange("bytes=10-500", 100)).toEqual([10, 99]);
		expect(parseRange("bytes=-5", 100)).toEqual([95, 99]);
		for (const r of ["bytes=100-", "bytes=9-3", "bytes=-0"]) expect(parseRange(r, 100)).toBe("bad");
		expect(sniff(new TextEncoder().encode("<svg xmlns=......"))).toBe("");
		expect(sniff(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 1, 2]))).toBe("video/mp4");
		expect(MEDIA_CHUNK).toBeLessThan(2_000_000); // batas satu baris SQLite di Durable Object
	});
});

describe("Asisten KD paham KD Chat", () => {
	it.each([
		["gimana cara chat pribadi sama operator lain", "kd-chat-mulai"], ["cara bikin grup chat", "kd-chat-grup"], ["video saya tidak bisa diputar di chat", "kd-chat-foto-video"],
		["admin bisa baca chat pribadi ga", "kd-chat-hapus"], ["bisa copy paste gambar di chat ga", "kd-chat-salin-tempel"], ["bulatan chat mau diperbesar", "gelembung-ukuran"], ["tab chat tidak ada di saya", "kd-chat-masalah"],
	])("%s", (q, faq) => expect(selectKnowledge(q)).toContain(KB_FAQ.find((f) => f.id === faq)!.a));
});
