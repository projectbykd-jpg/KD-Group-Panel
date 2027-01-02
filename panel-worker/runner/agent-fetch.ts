// Jaringan AGEN LAPTOP. Dua hal yang ditangani di sini:
// 1) DNS ISP Indonesia sering membelokkan *.workers.dev / domain admin ke IP blokir (curl: "Could not connect", Chrome tetap
//    jalan karena memakai Secure DNS). Agen mencari IP lewat DNS-over-HTTPS (Cloudflare 1.1.1.1, lalu Google 8.8.8.8), baru
//    jatuh ke DNS Windows bila DoH tak terjangkau. Nama host TETAP dipakai untuk TLS (SNI + cek sertifikat), jadi keamanan HTTPS
//    tidak berubah; yang diganti hanya cara mencari IP. KD_AGENT_DNS=system mematikan DoH.
// 2) Bentuk Response disamakan dengan runner GitHub (curl): redirect TIDAK diikuti (adminReq yang mengurus), body sudah di-decode
//    (gzip/deflate/br) dan header content-encoding/length dibuang, tiap Set-Cookie dipertahankan terpisah.
import { lookup as sysLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import zlib from "node:zlib";

export const ADMIN_TIMEOUT_MS = 30_000;

type Resolved = { ip: string; via: "doh" | "system"; at: number };
const cache = new Map<string, Resolved>();
const CACHE_MS = 5 * 60_000;
let onDiag: (msg: string) => void = () => {};
const warned = new Set<string>();
/** Catatan diagnosa (mis. "DNS ISP membelokkan ...") dikirim ke log agen. */
export function setNetDiag(fn: (msg: string) => void): void {
	onDiag = fn;
}
export function resetDnsCache(): void {
	cache.clear();
	warned.clear();
}

function getJson(url: string, timeoutMs: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const req = (url.startsWith("http:") ? http : https).get(url, { headers: { accept: "application/dns-json" }, timeout: timeoutMs }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c: Buffer) => chunks.push(c));
			res.on("end", () => {
				try {
					resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
				} catch (e) {
					reject(e);
				}
			});
		});
		req.on("timeout", () => req.destroy(new Error("DoH timeout")));
		req.on("error", reject);
	});
}

const DOH = ["https://1.1.1.1/dns-query?type=A&name=", "https://8.8.8.8/resolve?type=A&name="];
async function dohA(host: string): Promise<string | null> {
	const list = String(process.env.KD_AGENT_DOH || "").trim() ? String(process.env.KD_AGENT_DOH).split(",").map((x) => x.trim()) : DOH; // untuk tes
	for (const base of list) {
		try {
			const j = (await getJson(base + encodeURIComponent(host), 6000)) as { Answer?: { type: number; data: string }[] };
			const ip = (j.Answer ?? []).find((a) => a.type === 1 && isIP(a.data) === 4)?.data;
			if (ip) return ip;
		} catch {
			/* coba penyedia berikutnya */
		}
	}
	return null;
}
function sysA(host: string): Promise<string | null> {
	return new Promise((r) => sysLookup(host, { family: 4 }, (err, addr) => r(err ? null : addr)));
}

/** IP untuk host: DoH dulu (anti DNS ISP dibelokkan), lalu DNS Windows. */
export async function resolveHost(host: string): Promise<Resolved> {
	if (isIP(host) || host === "localhost") return { ip: host === "localhost" ? "127.0.0.1" : host, via: "system", at: Date.now() };
	const c = cache.get(host);
	if (c && Date.now() - c.at < CACHE_MS) return c;
	const useDoh = String(process.env.KD_AGENT_DNS || "").toLowerCase() !== "system";
	const doh = useDoh ? await dohA(host) : null;
	let r: Resolved | null = doh ? { ip: doh, via: "doh", at: Date.now() } : null;
	if (!r) {
		const s = await sysA(host);
		if (!s) throw new Error(`Alamat ${host} tidak ditemukan (DNS). Cek internet kantor.`);
		r = { ip: s, via: "system", at: Date.now() };
	} else if (!warned.has(host)) {
		warned.add(host);
		const s = await sysA(host);
		if (s && s !== r.ip) onDiag(`DNS internet kantor membelokkan ${host} ke ${s} (diblokir ISP); agen memakai DNS aman -> ${r.ip}.`);
	}
	cache.set(host, r);
	return r;
}

function decode(buf: Buffer, enc: string): Buffer {
	const e = enc.toLowerCase().trim();
	try {
		if (e === "gzip" || e === "x-gzip") return zlib.gunzipSync(buf);
		if (e === "deflate") {
			try {
				return zlib.inflateSync(buf);
			} catch {
				return zlib.inflateRawSync(buf);
			}
		}
		if (e === "br") return zlib.brotliDecompressSync(buf);
	} catch {
		/* body rusak/ tidak terkompres -> kembalikan apa adanya */
	}
	return buf;
}

function bodyOf(b: RequestInit["body"]): Buffer | null {
	if (b == null) return null;
	if (typeof b === "string") return Buffer.from(b);
	if (b instanceof URLSearchParams) return Buffer.from(b.toString());
	if (b instanceof ArrayBuffer) return Buffer.from(b);
	if (ArrayBuffer.isView(b)) return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
	throw new Error("Jenis body permintaan tidak didukung agen.");
}

/** fetch pengganti untuk agen: DoH + tanpa ikut redirect + body di-decode + Set-Cookie terpisah. */
export async function netFetch(url: string, init: RequestInit = {}, timeoutMs = ADMIN_TIMEOUT_MS): Promise<Response> {
	const u = new URL(url);
	const mod = u.protocol === "https:" ? https : u.protocol === "http:" ? http : null;
	if (!mod) throw new Error("Protokol tidak didukung: " + u.protocol);
	const host = u.hostname.replace(/^\[|\]$/g, "");
	const { ip } = await resolveHost(host);
	const lookup: LookupFunction = (_h, opts, cb) => {
		if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: ip, family: isIP(ip) || 4 }]);
		else cb(null, ip, isIP(ip) || 4);
	};
	const headers: Record<string, string> = {};
	new Headers(init.headers).forEach((v, k) => (headers[k] = v));
	if (!headers["accept-encoding"]) headers["accept-encoding"] = "gzip, deflate, br";
	const body = bodyOf(init.body);
	if (body && !headers["content-length"]) headers["content-length"] = String(body.length);
	const method = String(init.method || "GET").toUpperCase();
	return new Promise<Response>((resolve, reject) => {
		const req = mod.request(
			{ protocol: u.protocol, hostname: host, servername: isIP(host) ? undefined : host, port: u.port || undefined, path: u.pathname + u.search, method, headers, lookup, timeout: timeoutMs },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("error", reject);
				res.on("end", () => {
					const status = res.statusCode ?? 0;
					const out = new Headers();
					for (const [k, v] of Object.entries(res.headers)) {
						if (v == null || /^(content-encoding|content-length|transfer-encoding|set-cookie|connection|keep-alive)$/i.test(k)) continue;
						out.append(k, Array.isArray(v) ? v.join(", ") : String(v));
					}
					for (const c of res.headers["set-cookie"] ?? []) out.append("set-cookie", c);
					const raw = decode(Buffer.concat(chunks), String(res.headers["content-encoding"] || ""));
					const noBody = status === 204 || status === 304 || status < 200 || method === "HEAD";
					resolve(new Response(noBody ? null : new Uint8Array(raw), { status: status < 200 || status > 599 ? 502 : status, headers: out }));
				});
			},
		);
		req.on("timeout", () => req.destroy(new Error(`Tidak ada jawaban dari ${host} dalam ${Math.round(timeoutMs / 1000)} dtk`)));
		req.on("error", reject);
		if (init.signal) init.signal.addEventListener("abort", () => req.destroy(new Error("dibatalkan")), { once: true });
		if (body) req.write(body);
		req.end();
	});
}

/** fetch ke admin website: LANGSUNG dari laptop (IP kantor), tanpa proxy. */
export function adminFetch(url: string, init: RequestInit = {}, timeoutMs = ADMIN_TIMEOUT_MS): Promise<Response> {
	return netFetch(url, init, timeoutMs);
}
