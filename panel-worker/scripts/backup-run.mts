// Dijalankan GitHub Actions (backup.yml): menyusun file cadangan terenkripsi lalu mengunggahnya ke Google Drive.
// REPO INI PUBLIK -> log run bisa dibaca siapa pun: jangan pernah mencetak nama tabel, isi, alamat unggah, atau pesan galat mentah.
import { createClient } from "@libsql/client";
import { createHash } from "node:crypto";
import { fileHeader, importPublic, seal, type Block } from "../src/lib/backup-crypt";
import { readPage, readSchema, tablesOf, type Query } from "../src/lib/backup-dump";

const env = process.env, PANEL = (env.PANEL_URL || "https://panel-worker.projectbykd.workers.dev").replace(/\/+$/, "");
const NEWS = ["news_article", "news_source", "bot_kv", "ai_usage"];
const clean = (v?: string) => String(v ?? "").replace(/^\uFEFF/, "").trim();

async function retry<T>(fn: (i: number) => Promise<T>): Promise<T> {
	for (let i = 0; ; i++) try { return await fn(i); } catch (e) { if (i >= 3) throw e; await new Promise((r) => setTimeout(r, 2000 * 2 ** i)); }
}
async function panel(body: object): Promise<Response> {
	return fetch(PANEL + "/__backup", { method: "POST", headers: { authorization: "Bearer " + clean(env.CRON_KEY), "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
}
function turso(url: string, authToken: string): Query {
	const c = createClient({ url, authToken, intMode: "bigint" });
	return async (sql, args = []) => { const r = await retry(() => c.execute({ sql, args })); return r.rows.map((row) => Object.fromEntries(r.columns.map((n, i) => [n, row[i]]))); };
}

const st = await panel({ op: "start" });
const s = (await st.json().catch(() => ({}))) as { ok?: boolean; skip?: string; error?: string; id: string; at: string; fp: string; pub: { kty: string; n: string; e: string }; upload: string; tables: string[]; news: boolean };
if (!s.ok) { console.log("::error::Panel menolak memulai backup (HTTP " + st.status + ")."); process.exit(1); }
if (s.skip) { console.log("Dilewati: " + s.skip); process.exit(0); }
try {
	const key = await importPublic(s.pub), parts: Uint8Array[] = [fileHeader({ id: s.id, fp: s.fp, at: s.at })], counts: Record<string, number> = {}, missing: string[] = [];
	let seq = 0;
	const add = async (b: Block) => { parts.push(await seal(key, s.id, seq++, b)); };
	const d1 = (body: object) => retry(async (i) => { const r = await panel({ id: s.id, seq, limit: 150 >> i, ...body }); if (!r.ok) throw new Error("HTTP " + r.status); return { bytes: new Uint8Array(await r.arrayBuffer()), rows: Number(r.headers.get("x-rows")), next: r.headers.get("x-next") ?? "" }; });
	parts.push((await d1({ op: "schema" })).bytes); seq++;
	for (const table of s.tables) for (let after = "", more = true; more; more = !!after) {
		const p = await d1({ op: "d1", table, after });
		parts.push(p.bytes); seq++; counts["d1." + table] = (counts["d1." + table] ?? 0) + p.rows; after = p.next;
	}
	const dump = async (db: string, query: Query, only?: string[]) => {
		const schema = (await readSchema(query)).filter((i) => !only || only.some((n) => new RegExp(`\\b${n}\\b`).test(i.sql)));
		await add({ kind: "schema", db, items: schema });
		for (const t of tablesOf(schema)) for (let after = "", more = true; more; more = !!after) {
			const p = await readPage(query, db, t, after, 200);
			await add(p.block); counts[`${db}.${t.name}`] = (counts[`${db}.${t.name}`] ?? 0) + p.block.rows.length; after = p.next;
		}
	};
	const spare = clean(env.TURSO_SPARE_URL), main = clean(env.TURSO_URL);
	if (!main) throw new Error("Secret Turso belum diisi.");
	if (spare) await dump("turso2", turso(spare, clean(env.TURSO_SPARE_TOKEN)));
	// DB 1 (BOT News) boleh gagal/kena kuota tanpa menggagalkan cadangan data panel; kekurangannya dicatat & ditampilkan di panel.
	// Yang sudah terlanjur ditulis dibuang supaya isi file tetap konsisten.
	if (!s.news) missing.push("BOT News (DB 1 kena kuota)");
	else {
		const keep = { n: parts.length, seq, counts: { ...counts } };
		try { await dump("turso1", turso(main, clean(env.TURSO_TOKEN)), spare ? NEWS : undefined); } catch (e) {
			if (!spare) throw e;
			parts.length = keep.n; seq = keep.seq; for (const k of Object.keys(counts)) if (!(k in keep.counts)) delete counts[k];
			missing.push("BOT News (DB 1 gagal dibaca)");
		}
	}
	await add({ kind: "end", blocks: seq, counts, missing });
	const file = Buffer.concat(parts), md5 = createHash("md5").update(file).digest("hex");
	const up = await fetch(s.upload, { method: "PUT", body: file, signal: AbortSignal.timeout(15 * 60_000) });
	if (!up.ok) throw new Error("Google Drive menolak unggahan (HTTP " + up.status + ").");
	const id = ((await up.json()) as { id: string }).id;
	const f = await panel({ op: "finish", id: s.id, file: id, bytes: file.length, md5, rows: Object.values(counts).reduce((a, b) => a + b, 0), missing });
	if (!f.ok) { console.log("::error::Verifikasi di Google Drive gagal. Rincian di Admin > Backup."); process.exit(1); }
	console.log(`Selesai: ${(file.length / 1048576).toFixed(1)} MB terenkripsi, terverifikasi di Google Drive.`);
} catch (e) {
	const msg = e instanceof Error ? e.message : String(e);
	await panel({ op: "fail", id: s.id, error: msg }).catch(() => {});
	console.log("::error::Backup gagal. Rincian di Admin > Backup pada panel.");
	process.exit(1);
}
