import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { adminPruneActivityLog } from "../src/api/admin";
import { checkLogin } from "../src/api/auth";
import { chatCreateGroup, chatDeleteConv, chatDeleteMessage, chatEdit, chatForward, chatGroupUpdate, chatList, chatMediaRequest, chatMessages, chatOpenDm, chatPin, chatPref, chatPrune, chatReact, chatRead, chatSearch, chatSend, chatSendMany, chatUploadStart, mentioned, resetChatFlag, chatGifSearch, chatStickers, chatStickerUploadStart, chatStickerSave, chatStickerFromMsg, chatStickerDelete } from "../src/api/chat";
import { normalizeGiphy, validGifUrl } from "../src/lib/chat-gif";
import { resetIntegrationsCache, saveIntegrations } from "../src/lib/integrations";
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

	it("pesan beruntun dikirim sekaligus: urutan terjaga, satu perjalanan simpan, kirim ulang tidak dobel, batas per menit dihitung semua", async () => {
		const c = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id;
		const items = ["p1", "p2", "pp", "p4"].map((text, i) => ({ text, cid: "beruntun-" + i }));
		const r = await ok(chatSendMany(ctx.env, tok.Ani, c, items));
		expect(r.items.map((m: Any) => m.text)).toEqual(["p1", "p2", "pp", "p4"]);
		expect(r.items.map((m: Any) => m.id)).toEqual([...r.items.map((m: Any) => m.id)].sort((a: number, b: number) => a - b));
		expect(pushes.filter((p) => p.msg.t === "msg").map((p) => p.msg.m!.text)).toEqual(["p1", "p2", "pp", "p4"]); // real-time ke penerima, urut
		const conv = (await list("Budi")).convs[0];
		expect(conv).toMatchObject({ unread: 4, last: { text: "p4" } });
		expect((await list("Ani")).convs[0].members.find((x: Any) => x.id === id.Ani).read).toBe(r.items[3].id);
		// jaringan putus lalu dikirim ulang: tidak dobel, pesan baru di ujung tetap masuk
		const again = await ok(chatSendMany(ctx.env, tok.Ani, c, [...items.slice(2), { text: "p5", cid: "beruntun-5" }]));
		expect(again.items.map((m: Any) => m.text)).toEqual(["pp", "p4", "p5"]);
		expect((await ok(chatMessages(ctx.env, tok.Budi, c, 0))).items.map((m: Any) => m.text)).toEqual(["p1", "p2", "pp", "p4", "p5"]);
		expect(await no(chatSendMany(ctx.env, tok.Cici, c, [{ text: "x", cid: "bukan-anggota-1" }]))).toBe("Percakapan tidak ditemukan.");
		expect(await no(chatSendMany(ctx.env, tok.Ani, c, [{ text: "x", cid: "cid-kembar-1" }, { text: "y", cid: "cid-kembar-1" }]))).toMatch(/tidak valid/);
		expect(await no(chatSendMany(ctx.env, tok.Ani, c, []))).toMatch(/1 sampai 20/);
		setSys("sys_chat_per_min", 8);
		expect(await no(chatSendMany(ctx.env, tok.Ani, c, ["a", "b", "c", "d"].map((text, i) => ({ text, cid: "batas-menit-" + i }))))).toMatch(/Terlalu banyak/);
		expect((await ok(chatMessages(ctx.env, tok.Budi, c, 0))).items).toHaveLength(5); // ditolak utuh, tidak setengah
	});

	it("edit pesan sendiri: tanda diedit, real-time, ringkasan & balasan ikut berubah; orang lain, pesan lama, dan saat dimatikan ditolak", async () => {
		const c = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id;
		const a = (await ok(say("Ani", c, "halo slah ketik"))).m;
		const r = (await ok(say("Budi", c, "apa?", { reply: a.id }))).m;
		const e = (await ok(chatEdit(ctx.env, tok.Ani, a.id, " halo salah ketik "))).m;
		expect(e).toMatchObject({ id: a.id, text: "halo salah ketik" });
		expect(e.ed).toBeGreaterThan(0);
		expect(pushes.at(-1)!.msg).toMatchObject({ t: "edit", m: { id: a.id, text: "halo salah ketik" } });
		const items = (await ok(chatMessages(ctx.env, tok.Budi, c, 0))).items;
		expect(items.find((m: Any) => m.id === r.id).reply.text).toBe("halo salah ketik");
		expect(await no(chatEdit(ctx.env, tok.Budi, a.id, "bajak"))).toMatch(/Hanya pengirim/);
		expect(await no(chatEdit(ctx.env, tok.Boss, a.id, "bajak"))).toMatch(/Hanya pengirim/); // admin pun tidak bisa mengubah kata-kata orang
		expect(await no(chatEdit(ctx.env, tok.Ani, a.id, "  "))).toMatch(/kosong/);
		const last = (await ok(say("Ani", c, "terakhir"))).m;
		await ok(chatEdit(ctx.env, tok.Ani, last.id, "terakhir (revisi)"));
		expect((await list("Budi")).convs[0].last.text).toBe("terakhir (revisi)");
		turso.current!.raw.prepare(`UPDATE chat_msg SET at = ? WHERE id = ?`).run(Date.now() - 49 * 3600e3, a.id);
		expect(await no(chatEdit(ctx.env, tok.Ani, a.id, "telat"))).toMatch(/sampai 48 jam/);
		setSys("sys_chat_edit_hours", 0);
		expect(await no(chatEdit(ctx.env, tok.Ani, last.id, "x"))).toMatch(/dimatikan/);
		await ok(chatDeleteMessage(ctx.env, tok.Boss, last.id));
		expect(turso.current!.raw.prepare(`SELECT COUNT(*) AS n FROM chat_edit WHERE msg_id = ?`).get(last.id)).toMatchObject({ n: 0 });
	});

	it("@sebut: nama persis (boleh berspasi), bukan potongan nama/email; tanda sebutan belum dibaca di daftar", async () => {
		const ppl = [{ id: 1, name: "Ani" }, { id: 2, name: "Ani Dua" }, { id: 3, name: "Budi" }];
		expect(mentioned("tolong @ani dua cek, @Budi juga", ppl).sort()).toEqual([2, 3]);
		expect(mentioned("@Ani, lalu @Ani Dua", ppl).sort()).toEqual([1, 2]);
		expect(mentioned("email budi@budi.com dan @Budiman", ppl)).toEqual([]);
		const g = (await ok(chatCreateGroup(ctx.env, tok.Ani, "Tim", [id.Budi, id.Cici]))).id;
		await ok(chatPref(ctx.env, tok.Budi, g, "mute", true));
		await ok(say("Ani", g, "@budi tolong cek"));
		await ok(say("Ani", g, "biasa saja"));
		const b = (await list("Budi")).convs.find((x: Any) => x.id === g);
		expect(b).toMatchObject({ unread: 2, ment: 1, mute: true });
		expect((await list("Cici")).convs.find((x: Any) => x.id === g).ment).toBe(0);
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

	it("dokumen: PDF/Excel/CSV asli diterima & selalu diunduh dengan nama aslinya; isi palsu & terlalu besar ditolak", async () => {
		(globalThis as Any).FixedLengthStream ??= class extends TransformStream { constructor() { super(); } }; // bawaan Workers, tidak ada di Node
		const c = await dm(), enc = (t: string) => new TextEncoder().encode(t);
		const send = async (mime: string, bytes: Uint8Array, name: string) => {
			const u = await ok(chatUploadStart(ctx.env, tok.Ani, c, mime, bytes.length));
			const r = await put(u.url, 0, bytes);
			if (r.status !== 200) return r.status;
			return (await ok(say("Ani", c, "", { media: { id: u.id, name, w: 99 } }))).m;
		};
		const pdf = await send("application/pdf", enc("%PDF-1.7\n1 0 obj\n"), 'Laporan "Okt"/2026.pdf');
		expect(pdf.media).toMatchObject({ mime: "application/pdf", name: "Laporan _Okt_2026.pdf", w: 0 });
		const res = await chatMediaRequest(new Request("https://p" + pdf.media.url), ctx.env);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-disposition")).toContain("attachment"); // tidak pernah dibuka di halaman panel
		expect(res.headers.get("content-disposition")).toContain("Laporan%20_Okt_2026.pdf");
		const xlsx = await send("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", new Uint8Array([0x50, 0x4b, 3, 4, 20, 0, 0, 0]), "rekap.xlsx");
		expect(xlsx.media.mime).toMatch(/spreadsheet/);
		expect((await send("text/csv", enc("tanggal,omset\n2026-10-01,100\n"), "a.csv")).media.name).toBe("a.csv");
		expect(await send("application/pdf", PNG, "palsu.pdf")).toBe(415); // foto diganti nama jadi .pdf
		expect(await send("text/plain", new Uint8Array([0x4d, 0x5a, 0, 0, 3, 0]), "virus.txt")).toBe(415); // program diganti nama jadi .txt
		expect(await no(chatUploadStart(ctx.env, tok.Ani, c, "application/pdf", 21 * 1048576))).toMatch(/Dokumen terlalu besar \(maksimal 20 MB\)/);
		expect(await no(chatUploadStart(ctx.env, tok.Ani, c, "application/x-msdownload", 10))).toMatch(/tidak didukung/);
		expect((await list("Budi")).convs[0].last.text).toBe("📄 a.csv");
		expect((await ok(chatSearch(ctx.env, tok.Budi, c, "", "media"))).items).toEqual([]); // galeri foto & video tidak memuat dokumen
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
		["saya salah ketik di chat bisa diubah ga", "kd-chat-edit"], ["kenapa tombol edit hilang", "kd-chat-edit"], ["cara mention teman di grup", "kd-chat-sebut"], ["cara bikin huruf tebal di chat", "kd-chat-format"],
		["bisa kirim pdf di chat?", "kd-chat-dokumen"], ["muncul isi file tidak sesuai jenisnya", "kd-chat-dokumen"], ["spoiler itu apa", "kd-chat-format"],
	])("%s", (q, faq) => expect(selectKnowledge(q)).toContain(KB_FAQ.find((f) => f.id === faq)!.a));
});

describe("fitur lengkap: reaksi, sematan, terusan, cari, bisukan", () => {
	const dm = async () => (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id as number;
	const grup = async () => (await ok(chatCreateGroup(ctx.env, tok.Ani, "Tim", [id.Budi, id.Cici]))).id as number;
	const isi = async (who: string, c: number, before = 0, from = 0) => (await ok(chatMessages(ctx.env, tok[who], c, before, from)));

	it("reaksi: satu per akun, tekan lagi = dicabut, orang luar & admin bukan anggota ditolak", async () => {
		const c = await dm(), m = (await ok(say("Ani", c, "halo"))).m.id;
		expect((await ok(chatReact(ctx.env, tok.Budi, m, "👍"))).re).toEqual([[id.Budi, "👍"]]);
		expect((await ok(chatReact(ctx.env, tok.Budi, m, "🔥"))).re).toEqual([[id.Budi, "🔥"]]);
		expect(pushes.at(-1)!.to).toHaveLength(2);
		expect((await isi("Ani", c)).items.at(-1).re).toEqual([[id.Budi, "🔥"]]);
		expect((await ok(chatReact(ctx.env, tok.Budi, m, "🔥"))).re).toEqual([]);
		await no(chatReact(ctx.env, tok.Budi, m, "<b>"));
		await no(chatReact(ctx.env, tok.Cici, m, "👍"));
		await no(chatReact(ctx.env, tok.Boss, m, "👍"));
	});

	it("sematan: grup hanya pembuat/ADMIN; pesan dihapus = sematan hilang; tidak bisa menyematkan pesan percakapan lain", async () => {
		const g = await grup(), d = await dm(), m = (await ok(say("Budi", g, "jadwal"))).m.id, lain = (await ok(say("Ani", d, "pribadi"))).m.id;
		await no(chatPin(ctx.env, tok.Budi, g, m));
		await no(chatPin(ctx.env, tok.Ani, g, lain));
		await ok(chatPin(ctx.env, tok.Ani, g, m));
		const pin = async () => (await list("Budi")).convs.find((x: Any) => x.id === g).pin;
		expect(await pin()).toMatchObject({ id: m, text: "jadwal" });
		await ok(chatDeleteMessage(ctx.env, tok.Boss, m));
		expect(await pin()).toBeNull();
		await no(chatPin(ctx.env, tok.Cici, d, lain));
	});

	it("terusan: hanya dari percakapan yang boleh dibaca ke percakapan miliknya, kirim ulang tidak dobel", async () => {
		const d = await dm(), g = await grup(), m = (await ok(say("Budi", d, "info penting"))).m.id;
		const r = await ok(chatForward(ctx.env, tok.Ani, m, [g], "kunci-terus-1"));
		expect(r.sent[0]).toMatchObject({ text: "info penting", fwd: "Budi", by: id.Ani });
		expect((await ok(chatForward(ctx.env, tok.Ani, m, [g], "kunci-terus-1"))).sent[0].id).toBe(r.sent[0].id);
		await no(chatForward(ctx.env, tok.Cici, m, [g], "kunci-terus-2"));
		const d2 = (await ok(chatOpenDm(ctx.env, tok.Budi, id.Cici))).id;
		await no(chatForward(ctx.env, tok.Ani, m, [d2], "kunci-terus-3"));
		await no(chatForward(ctx.env, tok.Ani, m, [], "kunci-terus-4"));
	});

	it("cari: huruf %, _ dan \\ harfiah, tidak bocor ke bukan anggota, pesan terhapus tidak ikut", async () => {
		const c = await dm(); await ok(say("Ani", c, "bonus 50% depo")); const x = (await ok(say("Ani", c, "bonus 500 depo"))).m.id;
		const cari = async (q: string) => (await ok(chatSearch(ctx.env, tok.Budi, c, q, ""))).items.map((i: Any) => i.text);
		expect(await cari("50%")).toEqual(["bonus 50% depo"]);
		expect(await cari("BONUS")).toHaveLength(2);
		await ok(chatDeleteMessage(ctx.env, tok.Boss, x));
		expect(await cari("bonus")).toHaveLength(1);
		await no(chatSearch(ctx.env, tok.Cici, c, "bonus", ""));
	});

	it("lompat ke pesan lama: satu ambil menutup celah tanpa bolong", async () => {
		setSys("sys_chat_per_min", 200);
		const c = await dm(), ids: number[] = [];
		for (let i = 0; i < 100; i++) ids.push((await ok(say("Ani", c, "p" + i))).m.id);
		const akhir = await isi("Budi", c), r = await isi("Budi", c, akhir.items[0].id, ids[20]);
		const semua = [...r.items, ...akhir.items].map((i: Any) => i.id);
		expect(semua).toEqual(ids.slice(6));
		expect(r.more).toBe(true);
	});

	it("bisukan & paling atas hanya untuk akun itu; hapus percakapan membersihkan semua tabel", async () => {
		const c = await dm(), m = (await ok(say("Ani", c, "x"))).m.id;
		await ok(chatPref(ctx.env, tok.Budi, c, "mute", true)); await ok(chatPref(ctx.env, tok.Budi, c, "top", true));
		expect((await list("Budi")).convs[0]).toMatchObject({ mute: true, top: true });
		expect((await list("Ani")).convs[0]).toMatchObject({ mute: false, top: false });
		await no(chatPref(ctx.env, tok.Budi, c, "uid", true));
		await no(chatPref(ctx.env, tok.Cici, c, "mute", true));
		await ok(chatReact(ctx.env, tok.Budi, m, "👍")); await ok(chatPin(ctx.env, tok.Budi, c, m)); await ok(chatForward(ctx.env, tok.Budi, m, [c], "kunci-terus-9"));
		await ok(chatDeleteConv(ctx.env, tok.Boss, c));
		for (const t of ["chat_react", "chat_fwd", "chat_pin", "chat_pref"]) expect(turso.current!.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get(), t).toEqual({ n: 0 });
	});

	it("pesan suara: isi dicek, label benar, terusan punya salinan sendiri", async () => {
		const c = await dm(), g = await grup(), data = new Uint8Array(40); data.set([0x1a, 0x45, 0xdf, 0xa3]);
		const u = await ok(chatUploadStart(ctx.env, tok.Ani, c, "audio/webm", data.length));
		expect((await chatMediaRequest(new Request("https://x" + u.url + "&i=0", { method: "PUT", body: data, headers: { "content-length": String(data.length) } }), ctx.env)).status).toBe(200);
		const m = (await ok(say("Ani", c, "", { media: { id: u.id, w: 0, h: 0, dur: 3, wave: "0123456789abcdef" } }))).m;
		expect(m.media).toMatchObject({ mime: "audio/webm", wave: "0123456789abcdef" });
		expect((await list("Budi")).convs.find((x: Any) => x.id === c).last.text).toBe("🎤 Pesan suara");
		const f = (await ok(chatForward(ctx.env, tok.Ani, m.id, [g], "kunci-suara-1"))).sent[0];
		expect(f.media.id).not.toBe(m.media.id);
		await ok(chatDeleteMessage(ctx.env, tok.Boss, m.id));
		vi.stubGlobal("FixedLengthStream", class extends TransformStream { constructor() { super(); } }); // hanya ada di Workers
		const res = await chatMediaRequest(new Request("https://x" + f.media.url), ctx.env);
		expect(res.status).toBe(200);
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(data);
		vi.unstubAllGlobals();
		await no(chatUploadStart(ctx.env, tok.Ani, c, "audio/webm", 50_000_000));
	});

	it("admin membaca chat orang lain tercatat sekali per jeda; chat sendiri & anggota biasa tidak", async () => {
		const c = await dm(), g = await grup(); await ok(say("Ani", c, "rahasia kita"));
		const log = () => (ctx.db.prepare(`SELECT username, detail FROM activity_log WHERE action = 'BACA CHAT' ORDER BY id`).all() as Any[]).map((r) => ({ ...r }));
		await isi("Ani", c); await isi("Budi", c); await list("Boss");
		expect(log()).toEqual([]);
		await isi("Boss", c); await isi("Boss", c); await ok(chatSearch(ctx.env, tok.Boss, c, "rahasia", ""));
		expect(log()).toEqual([{ username: "Boss", detail: "Membaca chat pribadi Ani ↔ Budi" }]);
		await isi("Boss", g); await list("Boss", true); await list("Ani", true);
		expect(log()).toHaveLength(3);
		expect(JSON.stringify(log())).not.toContain("rahasia kita");
		turso.current!.raw.exec(`UPDATE chat_audit SET at = at - 11 * 60000`);
		await isi("Boss", c);
		expect(log()).toHaveLength(4);
		const milik = (await ok(chatOpenDm(ctx.env, tok.Boss, id.Ani))).id; await isi("Boss", milik);
		expect(log()).toHaveLength(4);
		// retensi biasa (7 hari) tidak menghapus catatan ini
		ctx.db.exec(`UPDATE activity_log SET ts = datetime('now', '-30 days')`);
		await ok(adminPruneActivityLog(ctx.env, tok.Boss));
		expect(log()).toHaveLength(4);
		ctx.db.exec(`UPDATE activity_log SET ts = datetime('now', '-200 days')`);
		await ok(adminPruneActivityLog(ctx.env, tok.Boss));
		expect(log()).toHaveLength(0);
	});

	it("asisten paham fitur baru", () => {
		for (const [q, f] of [["cara kirim voice note", "kd-chat-suara"], ["bagaimana bisukan grup", "kd-chat-fitur"], ["cara teruskan pesan", "kd-chat-fitur"], ["apakah admin baca chat saya tercatat", "kd-chat-catatan-admin"]]) expect(selectKnowledge(q), q).toContain(KB_FAQ.find((x) => x.id === f)!.a.slice(0, 60));
	});
});

// GIF (GIPHY) & stiker buatan sendiri: alamat GIF divalidasi server, key tidak pernah ke browser, stiker milik pribadi.
describe("GIF & stiker", () => {
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, ...new Array(40).fill(7)]);
	const put = (url: string, i: string | number, b: Uint8Array) => chatMediaRequest(new Request("https://p" + url + "&i=" + i, { method: "PUT", body: b as BodyInit, headers: { "content-length": String(b.length) } }), ctx.env);
	const dm = async () => (await ok(chatOpenDm(ctx.env, tok.Ani, id.Budi))).id as number;
	const GIF = { id: "abc123XYZ", url: "https://media2.giphy.com/media/v1.Y2lk/abc123XYZ/giphy.gif", prev: "https://media2.giphy.com/media/v1.Y2lk/abc123XYZ/200w.webp", w: 480, h: 270 };
	const makeSticker = async (who = "Ani") => {
		const u = await ok(chatStickerUploadStart(ctx.env, tok[who], "image/png", PNG.length));
		expect((await put(u.url, 0, PNG)).status).toBe(200);
		return (await ok(chatStickerSave(ctx.env, tok[who], u.id, 512, 512))).item;
	};
	beforeEach(() => { resetIntegrationsCache(); vi.unstubAllGlobals(); });

	it("alamat GIF: hanya CDN GIPHY https tanpa '..' yang lolos", () => {
		expect(validGifUrl(GIF.url)).toBe(GIF.url);
		expect(validGifUrl("https://i.giphy.com/media/xyz12/giphy.webp")).toBeTruthy();
		for (const bad of ["http://media.giphy.com/media/a/giphy.gif", "https://media.giphy.com.evil.com/media/a/giphy.gif", "https://evil.com/media/a/giphy.gif", "https://media.giphy.com/media/../x/giphy.gif", "javascript:alert(1)//media.giphy.com/media/a.gif", "https://media.giphy.com/media/a/giphy.svg", "https://media.giphy.com/media/a/\"><img.gif"])
			expect(validGifUrl(bad), bad).toBe("");
		expect(normalizeGiphy({ id: "x1y2z3", title: "lol", images: { fixed_width: { url: "https://evil.com/a.gif" } } })).toBeNull();
	});

	it("cari GIF: tanpa key = petunjuk admin; dengan key lewat server, di-cache, galat kuota dijelaskan", async () => {
		const c = await dm();
		expect(await no(chatGifSearch(ctx.env, tok.Ani, "lucu", 0, "gifs"))).toMatch(/GIPHY API key.*Admin > Integrasi/);
		expect((await list("Ani")).limits.gif).toBe(false);
		expect(await saveIntegrations(ctx.env, { int_giphy_key: "abcdefghijklmnopqrstuvwxyz123456" })).toMatchObject({ ok: true });
		resetIntegrationsCache();
		const calls: string[] = [];
		vi.stubGlobal("fetch", async (u: string) => { calls.push(String(u)); return Response.json({ data: [{ id: GIF.id, title: "Ngakak", images: { downsized_medium: { url: GIF.url, width: "480", height: "270" }, fixed_width: { webp: GIF.prev, url: GIF.url } } }, { id: "bad1", images: { original: { url: "https://evil.com/x.gif" } } }], pagination: { offset: 0, count: 2, total_count: 50 } }); });
		const r = await ok(chatGifSearch(ctx.env, tok.Ani, "  Funny ", 0, "gifs"));
		expect(r.items).toEqual([{ ...GIF, title: "Ngakak" }]);
		expect(r.next).toBe(2);
		expect(calls[0]).toMatch(/^https:\/\/api\.giphy\.com\/v1\/gifs\/search\?.*q=funny.*/);
		expect(calls[0]).toMatch(/rating=pg-13/);
		await ok(chatGifSearch(ctx.env, tok.Budi, "funny", 0, "gifs"));
		expect(calls).toHaveLength(1); // user lain, kata sama -> dari cache
		await ok(chatGifSearch(ctx.env, tok.Ani, "", 0, "stickers"));
		expect(calls[1]).toMatch(/\/v1\/stickers\/trending\?/);
		expect(JSON.stringify(r)).not.toMatch(/abcdefghijklmnop/); // key tidak pernah ikut jawaban
		expect((await list("Ani")).limits.gif).toBe(true);
		vi.stubGlobal("fetch", async () => new Response("", { status: 429 }));
		expect(await no(chatGifSearch(ctx.env, tok.Ani, "sedih", 0, "gifs"))).toMatch(/Jatah pencarian GIF/);
		void c;
	});

	it("kirim GIF: alamat palsu ditolak; tampil tanpa tanda tangan, bisa diteruskan, tidak masuk galeri", async () => {
		const c = await dm();
		expect(await no(say("Ani", c, "", { gif: { ...GIF, url: "https://evil.com/media/x/giphy.gif" } }))).toMatch(/GIF tidak valid/);
		expect(await no(say("Ani", c, "", { gif: { ...GIF, id: "<x>" } }))).toMatch(/GIF tidak valid/);
		const m = (await ok(say("Ani", c, "", { gif: GIF }))).m;
		expect(m.media).toMatchObject({ gif: 1, mime: "image/gif", url: GIF.url, prev: GIF.prev, w: 480, h: 270, id: "" });
		expect((await list("Budi")).convs[0].last.text).toBe("🎞️ GIF");
		const c2 = (await ok(chatOpenDm(ctx.env, tok.Ani, id.Cici))).id;
		const f = await ok(chatForward(ctx.env, tok.Ani, m.id, [c2], "fwd-gif-uji-1"));
		expect(JSON.stringify(f)).toMatch(/giphy\.com/);
		expect((await ok(chatSearch(ctx.env, tok.Ani, c, "", "media"))).items).toHaveLength(0);
		await ok(chatDeleteMessage(ctx.env, tok.Boss, m.id)); // tanpa file di vault: hapus tetap aman
	});

	it("stiker: buat, kirim (salinan), simpan dari pesan, milik pribadi, batas jumlah & ukuran, tidak ikut kedaluwarsa", async () => {
		const c = await dm();
		expect(await no(chatStickerUploadStart(ctx.env, tok.Ani, "image/svg+xml", 10))).toMatch(/PNG, WebP, JPG, atau GIF/);
		expect(await no(chatStickerUploadStart(ctx.env, tok.Ani, "image/png", 701 * 1024))).toMatch(/maksimal 700 KB/);
		const st = await makeSticker();
		expect(st).toMatchObject({ mime: "image/png", w: 512, h: 512 });
		expect(st.url).toMatch(/^\/chat\/m\?id=[0-9a-f]{32}&e=\d+&s=/);
		expect((await ok(chatStickers(ctx.env, tok.Ani))).items.map((x: Any) => x.id)).toEqual([st.id]);
		expect((await ok(chatStickers(ctx.env, tok.Budi))).items).toEqual([]);
		expect(await no(say("Budi", c, "", { sticker: st.id }))).toMatch(/tidak ditemukan di koleksi Anda/);
		expect(await no(chatStickerDelete(ctx.env, tok.Budi, st.id))).toMatch(/tidak ditemukan/);
		const m = (await ok(say("Ani", c, "", { sticker: st.id }))).m;
		expect(m.media).toMatchObject({ sticker: 1, mime: "image/png", size: PNG.length });
		expect(m.media.id).not.toBe(st.url.match(/id=([0-9a-f]+)/)[1]);
		expect((await list("Budi")).convs[0].last.text).toBe("🧩 Stiker");
		// orang lain menyimpan stiker yang diterimanya; orang di luar percakapan tidak bisa
		expect(await no(chatStickerFromMsg(ctx.env, tok.Cici, m.id))).toMatch(/tidak ditemukan/i);
		const saved = await ok(chatStickerFromMsg(ctx.env, tok.Budi, m.id));
		expect(saved.item.mime).toBe("image/png");
		const photo = (await ok(say("Ani", c, "teks biasa"))).m;
		expect(await no(chatStickerFromMsg(ctx.env, tok.Budi, photo.id))).toMatch(/Pesan sudah tidak ada|Hanya pesan stiker/);
		// hapus dari koleksi: pesan yang sudah terkirim tetap bisa dibuka
		await ok(chatStickerDelete(ctx.env, tok.Ani, st.id));
		expect((await ok(chatStickers(ctx.env, tok.Ani))).items).toEqual([]);
		expect((await chatMediaRequest(new Request("https://p" + m.media.url), ctx.env)).status).toBe(200);
		// kedaluwarsa chat (drop before) tidak menyentuh koleksi stiker (conv 0)
		await (ctx.env as Any).MEDIA.get("x").fetch("https://v/drop", { method: "POST", body: JSON.stringify({ before: Date.now() + 60_000 }) });
		expect((await chatMediaRequest(new Request("https://p" + saved.item.url), ctx.env)).status).toBe(200);
		expect((await chatMediaRequest(new Request("https://p" + m.media.url), ctx.env)).status).not.toBe(200);
		// batas jumlah per akun
		setSys("sys_chat_sticker_max", 5);
		for (let i = 0; i < 4; i++) await makeSticker("Budi");
		expect(await no(chatStickerUploadStart(ctx.env, tok.Budi, "image/png", PNG.length))).toMatch(/Koleksi stiker penuh \(maksimal 5\)/);
	});

	it("Asisten KD paham GIF & stiker", () => {
		const has = (q: string, faq: string) => expect(selectKnowledge(q), q).toContain(KB_FAQ.find((f) => f.id === faq)!.a);
		has("cara kirim gif lucu di chat", "kd-chat-gif");
		has("gif belum aktif kenapa", "kd-chat-gif-belum-aktif");
		has("gimana bikin stiker sendiri dari foto", "kd-chat-stiker");
		has("koleksi stiker penuh", "kd-chat-stiker-gagal");
		has("bisa kirim sticker ga", "kd-chat-stiker");
		has("cara hapus latar foto buat stiker", "kd-chat-stiker-hapus-latar");
		has("kok muncul tidak menemukan orang di foto ini", "kd-chat-stiker-hapus-latar");
		has("bisa generate stiker dari foto wajah?", "kd-chat-stiker-hapus-latar");
		for (const id of ["kd-chat-gif", "kd-chat-gif-belum-aktif", "kd-chat-stiker", "kd-chat-stiker-gagal", "kd-chat-stiker-hapus-latar"]) expect(KB_FAQ.some((f) => f.id === id)).toBe(true);
	});
});
