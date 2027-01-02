// MediaVault: Durable Object (SQLite) penyimpan byte foto/video KD Chat. Dipakai karena tersedia di paket gratis tanpa R2, dan isinya
// tidak membebani kuota Turso. File dipecah jadi potongan <= MEDIA_CHUNK (batas satu baris SQLite di DO = 2 MB).
// Hanya dipanggil dari Worker (src/api/chat.ts): izin & tanda tangan URL sudah diperiksa di sana; di sini hanya ukuran, jenis, dan isi file.

export const MEDIA_CHUNK = 1_800_000;
export const MEDIA_TYPES: Record<string, string> = {
	"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
	"video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
	"audio/mp4": "m4a", "audio/webm": "weba", "audio/ogg": "ogg", // pesan suara
	// dokumen: selalu diunduh (tidak pernah dibuka di halaman panel)
	"application/pdf": "pdf", "application/zip": "zip", "text/plain": "txt", "text/csv": "csv",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
	"application/msword": "doc", "application/vnd.ms-excel": "xls", "application/vnd.ms-powerpoint": "ppt",
};
/** Bukan foto/video/suara = dokumen. */
export const isDoc = (mime: string) => !/^(image|video|audio)\//.test(mime);
const ORPHAN_MS = 6 * 3600e3;

/** Jenis file dari byte pertamanya (bukan dari nama/klaim browser). */
export function sniff(b: Uint8Array): string {
	const s = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
	if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
	if (b[0] === 0x89 && s(1, 3) === "PNG") return "image/png";
	if (s(0, 4) === "GIF8") return "image/gif";
	if (s(0, 4) === "RIFF" && s(8, 4) === "WEBP") return "image/webp";
	if (s(0, 4) === "OggS") return "audio/ogg";
	if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "video/webm";
	if (["ftyp", "moov", "mdat", "wide", "free", "skip"].includes(s(4, 4))) return "video/mp4";
	if (s(0, 5) === "%PDF-") return "application/pdf";
	if (s(0, 4) === "PK\x03\x04") return "application/zip"; // juga docx/xlsx/pptx
	if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return "application/x-ole"; // doc/xls/ppt lama
	return "";
}
/** Teks biasa (txt/csv): tanpa byte NUL dan hampir tanpa karakter kendali. */
export function looksText(b: Uint8Array): boolean {
	let bad = 0;
	for (const x of b) { if (x === 0) return false; if (x < 9 || (x > 13 && x < 32 && x !== 27)) bad++; }
	return bad * 100 <= b.length;
}
const ZIPS = ["application/zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.openxmlformats-officedocument.presentationml.presentation"];
const OLES = ["application/msword", "application/vnd.ms-excel", "application/vnd.ms-powerpoint"];
const sameKind = (claimed: string, real: string) => claimed === real || (["video/quicktime", "audio/mp4"].includes(claimed) && real === "video/mp4") || (claimed === "audio/webm" && real === "video/webm")
	|| (ZIPS.includes(claimed) && real === "application/zip") || (OLES.includes(claimed) && real === "application/x-ole") || (claimed === "text/csv" && real === "text/plain");
/** Nama file unduhan yang aman untuk header (tanpa kutip, garis miring, karakter kendali). */
export function safeName(v: string | null, fallback: string): string {
	const n = String(v ?? "").normalize("NFC").replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 100);
	return n && !/^\.+$/.test(n) ? n : fallback;
}

/** "bytes=a-b" -> [awal, akhir]; null = tanpa Range; "bad" = di luar ukuran. */
export function parseRange(h: string | null, size: number): [number, number] | null | "bad" {
	const m = /^bytes=(\d*)-(\d*)$/.exec(h ?? "");
	if (!m || (!m[1] && !m[2])) return null;
	const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
	const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
	return start > end || start >= size ? "bad" : [start, end];
}

type Row = { id: string; conv: number; mime: string; size: number; chunks: number; done: number };

export class MediaVault {
	private readonly sql: SqlStorage;
	constructor(state: DurableObjectState) {
		this.sql = state.storage.sql;
		this.sql.exec(`CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, conv INTEGER NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, chunks INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, thumb BLOB);
			CREATE TABLE IF NOT EXISTS chunk (k TEXT PRIMARY KEY, id TEXT NOT NULL, data BLOB NOT NULL);
			CREATE INDEX IF NOT EXISTS chunk_id ON chunk (id);
			CREATE INDEX IF NOT EXISTS media_at ON media (at);`);
	}

	private one<T>(q: string, ...a: unknown[]): T | undefined {
		return [...this.sql.exec(q, ...(a as SqlStorageValue[]))][0] as T | undefined;
	}
	private drop(where: string, ...a: unknown[]): void {
		const v = a as SqlStorageValue[];
		this.sql.exec(`DELETE FROM chunk WHERE id IN (SELECT id FROM media WHERE ${where})`, ...v);
		this.sql.exec(`DELETE FROM media WHERE ${where}`, ...v);
	}

	/** Penuh: file paling lama dihapus sampai yang baru muat. */
	private room(size: number, cap: number): void {
		for (let i = 0; i < 500 && Number(this.one<{ n: number }>(`SELECT COALESCE(SUM(size), 0) AS n FROM media`)!.n) + size > cap; i++) {
			// koleksi 'Stiker saya' (conv = 0) tidak ikut tergusur: stiker kecil & dipilih user sendiri.
			const old = this.one<{ id: string }>(`SELECT id FROM media WHERE conv != 0 ORDER BY at LIMIT 1`);
			if (!old) break;
			this.drop(`id = ?`, old.id);
		}
	}

	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url), q = url.searchParams, id = q.get("id") ?? "";
		switch (url.pathname) {
			case "/start": {
				const b = (await req.json()) as { id: string; conv: number; mime: string; size: number; cap: number };
				this.drop(`done = 0 AND at < ?`, Date.now() - ORPHAN_MS);
				this.room(b.size, b.cap);
				this.sql.exec(`INSERT INTO media (id, conv, mime, size, chunks, at) VALUES (?, ?, ?, ?, ?, ?)`, b.id, b.conv, b.mime, b.size, Math.ceil(b.size / MEDIA_CHUNK), Date.now());
				return Response.json({ ok: true });
			}
			case "/chunk": {
				const m = this.one<Row>(`SELECT id, mime, size, chunks, done FROM media WHERE id = ?`, id);
				if (!m || m.done) return new Response("Unggahan tidak ditemukan atau sudah selesai.", { status: 404 });
				const buf = await req.arrayBuffer();
				if (q.get("i") === "t") {
					if (buf.byteLength > 150_000 || sniff(new Uint8Array(buf, 0, Math.min(16, buf.byteLength))) !== "image/jpeg") return new Response("Gambar kecil tidak valid.", { status: 400 });
					this.sql.exec(`UPDATE media SET thumb = ? WHERE id = ?`, buf, id);
					return new Response("ok");
				}
				const i = Number(q.get("i"));
				if (!Number.isInteger(i) || i < 0 || i >= m.chunks) return new Response("Potongan tidak valid.", { status: 400 });
				if (buf.byteLength !== (i === m.chunks - 1 ? m.size - i * MEDIA_CHUNK : MEDIA_CHUNK)) return new Response("Ukuran potongan tidak sesuai.", { status: 400 });
				const head = () => sniff(new Uint8Array(buf, 0, Math.min(16, buf.byteLength))) || (looksText(new Uint8Array(buf, 0, Math.min(8192, buf.byteLength))) ? "text/plain" : "");
				if (i === 0 && !sameKind(m.mime, head())) {
					this.drop(`id = ?`, id);
					return new Response("Isi file tidak sesuai jenisnya (nama file bisa diganti, isinya tidak). Kirim foto, video, PDF, Word, Excel, PowerPoint, CSV, TXT, atau ZIP yang asli.", { status: 415 });
				}
				this.sql.exec(`INSERT OR REPLACE INTO chunk (k, id, data) VALUES (?, ?, ?)`, id + ":" + i, id, buf);
				return new Response("ok");
			}
			case "/finish": {
				const m = this.one<Row & { th: number }>(`SELECT id, conv, mime, size, chunks, done, thumb IS NOT NULL AS th FROM media WHERE id = ?`, id);
				if (!m || m.conv !== Number(q.get("conv")) || m.done) return Response.json({ ok: false });
				if (Number(this.one<{ n: number }>(`SELECT COUNT(*) AS n FROM chunk WHERE id = ?`, id)!.n) !== m.chunks) return Response.json({ ok: false });
				this.sql.exec(`UPDATE media SET done = 1 WHERE id = ?`, id);
				return Response.json({ ok: true, mime: m.mime, size: m.size, thumb: !!m.th });
			}
			case "/copy": {
				// Terusan: salinan sendiri, supaya umur & penghapusannya terpisah dari yang asli.
				const b = (await req.json()) as { id: string; from: string; conv: number; cap: number };
				const src = () => this.one<Row>(`SELECT id, size FROM media WHERE id = ? AND done = 1`, b.from);
				const m = src();
				if (m) this.room(m.size, b.cap);
				if (!src()) return Response.json({ ok: false });
				this.sql.exec(`INSERT INTO chunk (k, id, data) SELECT ? || substr(k, ?), ?, data FROM chunk WHERE id = ?`, b.id, b.from.length + 1, b.id, b.from);
				this.sql.exec(`INSERT INTO media (id, conv, mime, size, chunks, done, at, thumb) SELECT ?, ?, mime, size, chunks, 1, ?, thumb FROM media WHERE id = ?`, b.id, b.conv, Date.now(), b.from);
				return Response.json({ ok: true });
			}
			case "/get":
				return this.serve(id, q.get("t") === "1", q.get("dl") === "1", req.headers.get("range"), q.get("n"));
			case "/drop": {
				const b = (await req.json()) as { id?: string; conv?: number; before?: number };
				if (b.id) this.drop(`id = ?`, b.id);
				if (b.conv) this.drop(`conv = ?`, b.conv);
				if (b.before) this.drop(`at < ? AND conv != 0`, b.before); // stiker koleksi (conv 0) tidak kedaluwarsa
				return Response.json({ ok: true });
			}
		}
		return new Response("?", { status: 404 });
	}

	private serve(id: string, thumb: boolean, dl: boolean, rangeHeader: string | null, name: string | null = null): Response {
		const m = this.one<Row>(`SELECT id, mime, size FROM media WHERE id = ? AND done = 1`, id);
		if (!m) return new Response("File sudah dihapus.", { status: 404, headers: { "cache-control": "no-store" } });
		const h: Record<string, string> = {
			"cache-control": "private, max-age=86400",
			"x-content-type-options": "nosniff",
			"cross-origin-resource-policy": "same-origin",
			"content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
		};
		if (thumb) {
			const t = this.one<{ thumb: ArrayBuffer | null }>(`SELECT thumb FROM media WHERE id = ?`, id)?.thumb;
			return t ? new Response(t, { headers: { ...h, "content-type": "image/jpeg" } }) : new Response("", { status: 404 });
		}
		const r = parseRange(rangeHeader, m.size);
		if (r === "bad") return new Response("", { status: 416, headers: { "content-range": `bytes */${m.size}` } });
		const [start, end] = r ?? [0, m.size - 1];
		h["content-type"] = m.mime.startsWith("text/") ? m.mime + "; charset=utf-8" : m.mime;
		h["accept-ranges"] = "bytes";
		h["content-length"] = String(end - start + 1);
		if (r) h["content-range"] = `bytes ${start}-${end}/${m.size}`;
		if (dl || isDoc(m.mime)) {
			const fb = `kd-chat-${id.slice(0, 8)}.${MEDIA_TYPES[m.mime] ?? "bin"}`, n = safeName(name, fb);
			h["content-disposition"] = `attachment; filename="${n.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(n)}`;
		}
		const { readable, writable } = new FixedLengthStream(end - start + 1);
		void (async () => {
			const w = writable.getWriter();
			try {
				for (let i = Math.floor(start / MEDIA_CHUNK); i * MEDIA_CHUNK <= end; i++) {
					const c = this.one<{ data: ArrayBuffer }>(`SELECT data FROM chunk WHERE k = ?`, id + ":" + i);
					if (!c) throw new Error("potongan hilang");
					const base = i * MEDIA_CHUNK;
					await w.write(new Uint8Array(c.data).subarray(Math.max(0, start - base), Math.min(MEDIA_CHUNK, end - base + 1)));
				}
				await w.close();
			} catch (e) {
				await w.abort(e).catch(() => {}); // penonton menutup video / file dihapus di tengah jalan
			}
		})();
		return new Response(readable, { status: r ? 206 : 200, headers: h });
	}
}
