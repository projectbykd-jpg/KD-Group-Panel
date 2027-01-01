// Dibundel jadi /backup-tools.js (scripts/build-ui.mjs), dimuat hanya saat Admin > Backup membuat kunci / menguji file.
// Kunci pribadi & isi cadangan hanya ada di browser admin; tidak ada satu pun yang dikirim ke server.
import { fingerprint, openBackup } from "../lib/backup-crypt";
import { toSql } from "../lib/backup-dump";

export async function newKey() {
	const p = (await crypto.subtle.generateKey({ name: "RSA-OAEP", hash: "SHA-256", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["encrypt", "decrypt"])) as CryptoKeyPair;
	const jwk = (await crypto.subtle.exportKey("jwk", p.privateKey)) as JsonWebKey, fp = await fingerprint(String(jwk.n));
	return { fp, pub: pubOf(jwk), file: JSON.stringify({ app: "KD-Agent", jenis: "kunci pemulihan backup", fp, jwk }, null, 1) };
}
const pubOf = (j: JsonWebKey) => ({ kty: j.kty, n: j.n, e: j.e });
export async function readKey(text: string) {
	let j: { jwk?: JsonWebKey } = {};
	try { j = JSON.parse(text); } catch { /* ditolak di bawah */ }
	if (!j?.jwk?.d || !j.jwk.n) throw new Error("Itu bukan file kunci pemulihan KD-Agent.");
	return { fp: await fingerprint(j.jwk.n), pub: pubOf(j.jwk), jwk: j.jwk };
}
/** Buka & cocokkan seluruh cadangan. `sql`: satu teks .sql per database. */
export async function check(file: ArrayBuffer, jwk: JsonWebKey) {
	const sql: Record<string, { now: string[]; after: string[] }> = {};
	const r = await openBackup(new Uint8Array(file), jwk, (b) => {
		if (b.kind === "end") return;
		const t = (sql[b.db] ??= { now: [], after: [] }), s = toSql(b);
		for (const x of s.now) t.now.push(x);
		for (const x of s.after) t.after.push(x);
	});
	return { at: r.header.at, missing: r.missing, tables: Object.keys(r.counts).length, rows: Object.values(r.counts).reduce((a, b) => a + b, 0), sql: Object.fromEntries(Object.entries(sql).map(([k, v]) => [k, [...v.now, ...v.after].join("\n") + "\n"])) as Record<string, string> };
}
