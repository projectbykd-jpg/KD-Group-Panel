// Format file cadangan (.kdbak) -- dipakai Worker (blok D1), runner GitHub Actions (blok Turso), dan skrip pemulihan.
// Versi browser ada di ui-src/Backup.html; perubahan format di sini WAJIB disamakan di sana.
//
//   "KDBAK1 {json}\n"  lalu blok berurutan:  [panjang u32][kunci AES dibungkus RSA 384 B][iv 12 B][isi AES-GCM]
//
// Isi blok = gzip(JSON). Tiap blok punya kunci AES sendiri yang dibungkus kunci PUBLIK pemilik: server & GitHub bisa menulis
// cadangan tetapi TIDAK bisa membacanya. Nomor urut + id cadangan ikut disahkan (AAD), jadi blok yang hilang, ditukar, atau
// diambil dari cadangan lain ketahuan. Blok terakhir ("end") memuat jumlah blok & baris tiap tabel untuk dicocokkan.
export const MAGIC = "KDBAK1 ";
const WRAP = 384; // RSA 3072 bit
const RSA = { name: "RSA-OAEP", hash: "SHA-256" } as const;

export type Cell = string | number | null | { $b: string } | { $i: string };
export type Block =
	| { kind: "schema"; db: string; items: { type: string; name: string; sql: string }[] }
	| { kind: "rows"; db: string; table: string; cols: string[]; rows: Cell[][] }
	| { kind: "end"; blocks: number; counts: Record<string, number>; missing: string[] };
export type Header = { id: string; fp: string; at: string };

const utf = new TextEncoder();
const pipe = async (b: Uint8Array, t: CompressionStream | DecompressionStream) =>
	new Uint8Array(await new Response(new Blob([b as never]).stream().pipeThrough(t as never)).arrayBuffer());
export const b64 = (b: Uint8Array): string => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
const aad = (id: string, seq: number) => utf.encode(`${id}|${seq}`);

/** Kunci publik: hanya RSA 3072 bit. Bagian rahasia (d, p, q, ...) tidak pernah diterima. */
export function cleanPublicJwk(j: unknown): { kty: "RSA"; n: string; e: "AQAB" } | null {
	const k = (j ?? {}) as Record<string, unknown>;
	return k.kty === "RSA" && k.e === "AQAB" && typeof k.n === "string" && /^[A-Za-z0-9_-]{512}$/.test(k.n) && !("d" in k) ? { kty: "RSA", n: k.n, e: "AQAB" } : null;
}
export async function fingerprint(n: string): Promise<string> {
	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", utf.encode(n)))].slice(0, 4).map((x) => x.toString(16).padStart(2, "0")).join("");
}
export const importPublic = (j: { kty: string; n: string; e: string }) => crypto.subtle.importKey("jwk", { ...j, ext: true }, RSA, false, ["encrypt"]);

export async function seal(pub: CryptoKey, id: string, seq: number, block: Block): Promise<Uint8Array> {
	const raw = crypto.getRandomValues(new Uint8Array(32)), iv = crypto.getRandomValues(new Uint8Array(12));
	const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
	const [wrapped, body] = await Promise.all([
		crypto.subtle.encrypt(RSA, pub, raw),
		pipe(utf.encode(JSON.stringify(block)), new CompressionStream("gzip")).then((z) => crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(id, seq) }, key, z as BufferSource)),
	]);
	const out = new Uint8Array(4 + WRAP + 12 + body.byteLength);
	new DataView(out.buffer).setUint32(0, out.length - 4);
	out.set(new Uint8Array(wrapped), 4);
	out.set(iv, 4 + WRAP);
	out.set(new Uint8Array(body), 16 + WRAP);
	return out;
}
export const fileHeader = (h: Header): Uint8Array => utf.encode(MAGIC + JSON.stringify(h) + "\n");

/** Buka seluruh cadangan; melempar bila kunci salah, file rusak/terpotong, atau jumlah baris tidak cocok. */
export async function openBackup(file: Uint8Array, privateJwk: JsonWebKey, each: (b: Block) => void | Promise<void>): Promise<{ header: Header; counts: Record<string, number>; missing: string[] }> {
	const nl = file.indexOf(10), head = new TextDecoder().decode(file.subarray(0, Math.max(0, nl)));
	if (!head.startsWith(MAGIC)) throw new Error("Bukan file cadangan KD-Agent.");
	const header = JSON.parse(head.slice(MAGIC.length)) as Header;
	if (header.fp !== (await fingerprint(String(privateJwk.n)))) throw new Error(`Kunci tidak cocok: cadangan ini memakai kunci ${header.fp}.`);
	const key = await crypto.subtle.importKey("jwk", privateJwk, RSA, false, ["decrypt"]);
	const view = new DataView(file.buffer, file.byteOffset, file.byteLength), got: Record<string, number> = {};
	for (let at = nl + 1, seq = 0; ; seq++) {
		if (at + 4 > file.length) throw new Error("File terpotong: bagian penutup tidak ada.");
		const len = view.getUint32(at), b = file.subarray(at + 4, at + 4 + len);
		if (b.length < len || len < WRAP + 28) throw new Error(`File terpotong di bagian ${seq + 1}.`);
		at += 4 + len;
		const raw = await crypto.subtle.decrypt(RSA, key, b.subarray(0, WRAP) as BufferSource);
		const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
		const z = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(WRAP, WRAP + 12) as BufferSource, additionalData: aad(header.id, seq) }, aes, b.subarray(WRAP + 12) as BufferSource);
		const block = JSON.parse(new TextDecoder().decode(await pipe(new Uint8Array(z), new DecompressionStream("gzip")))) as Block;
		if (block.kind === "end") {
			if (block.blocks !== seq || at !== file.length) throw new Error("Jumlah bagian tidak cocok.");
			for (const t of new Set([...Object.keys(block.counts), ...Object.keys(got)])) if ((block.counts[t] ?? 0) !== (got[t] ?? 0)) throw new Error(`Jumlah baris ${t} tidak cocok.`);
			return { header, counts: block.counts, missing: block.missing };
		}
		if (block.kind === "rows") { const t = `${block.db}.${block.table}`; got[t] = (got[t] ?? 0) + block.rows.length; }
		await each(block);
	}
}
