// Jaringan AGEN LAPTOP. Dua hal yang ditangani di sini:
// 1) DNS ISP Indonesia sering membelokkan *.workers.dev / domain admin ke IP blokir (curl: "Could not connect", Chrome tetap
//    jalan karena memakai Secure DNS). Agen mencari IP lewat DNS-over-HTTPS (Cloudflare 1.1.1.1, lalu Google 8.8.8.8), baru
//    jatuh ke DNS Windows bila DoH tak terjangkau. Nama host TETAP dipakai untuk TLS (SNI + cek sertifikat), jadi keamanan HTTPS
//    tidak berubah; yang diganti hanya cara mencari IP. KD_AGENT_DNS=system mematikan DoH.
// 2) Jaringan kantor PUTUS-NYAMBUNG ke Cloudflare (kasus nyata: separuh sambungan BARU tidak dijawab, yang sudah tersambung
//    tetap jalan). Karena itu sambungan yang berhasil DIPERTAHANKAN (keep-alive, satu kolam per IP) dan dipakai ulang untuk
//    permintaan berikutnya -- agen hampir tidak pernah membuka sambungan baru lagi. Sambungan lama yang ternyata sudah diputus
//    server diulang sekali lewat sambungan baru; semua IP gagal -> diulang satu putaran lagi sebelum menyerah.
// 3) Bentuk Response disamakan dengan runner GitHub (curl): redirect TIDAK diikuti (adminReq yang mengurus), body sudah di-decode
//    (gzip/deflate/br) dan header content-encoding/length dibuang, tiap Set-Cookie dipertahankan terpisah.
import { lookup as sysLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import zlib from "node:zlib";

export const ADMIN_TIMEOUT_MS = 30_000;

type Resolved = { ips: string[]; via: "doh" | "system"; at: number };
const cache = new Map<string, Resolved>();
const good = new Map<string, string>(); // host -> IP yang terakhir BERHASIL disambung (dicoba pertama)
const CACHE_MS = 5 * 60_000;
export const CONNECT_TIMEOUT_MS = 8_000;
let onDiag: (msg: string) => void = () => {};
const warned = new Set<string>();
const switchLogAt = new Map<string, number>(); // host -> kapan terakhir mencatat "pindah IP" (tidak spam log)
const SWITCH_LOG_MS = 30 * 60_000;
const pools = new Map<string, http.Agent>(); // "https|IP" -> kolam sambungan keep-alive
function poolFor(https_: boolean, ip: string): http.Agent {
	const k = (https_ ? "https|" : "http|") + ip;
	let a = pools.get(k);
	if (!a) {
		const opt = { keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 24, maxFreeSockets: 8, scheduling: "lifo" as const };
		a = https_ ? new https.Agent(opt) : new http.Agent(opt);
		pools.set(k, a);
	}
	return a;
}
/** Catatan diagnosa (mis. "DNS ISP membelokkan ...") dikirim ke log agen. */
export function setNetDiag(fn: (msg: string) => void): void {
	onDiag = fn;
}
export function resetDnsCache(): void {
	cache.clear();
	good.clear();
	warned.clear();
	switchLogAt.clear();
	for (const a of pools.values()) a.destroy();
	pools.clear();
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

const DOH = ["https://1.1.1.1/dns-query", "https://8.8.8.8/resolve"];
async function dohQuery(base: string, host: string, type: "A" | "AAAA"): Promise<string[]> {
	const j = (await getJson(`${base}${base.includes("?") ? "&" : "?"}type=${type}&name=${encodeURIComponent(host)}`, 6000)) as { Answer?: { type: number; data: string }[] };
	const want = type === "A" ? 1 : 28;
	return (j.Answer ?? []).filter((x) => x.type === want && isIP(x.data) === (type === "A" ? 4 : 6)).map((x) => x.data);
}
/** Semua IP dari DoH: IPv4 dulu lalu IPv6. Satu host Cloudflare biasanya punya 2 IPv4 + 2 IPv6, dan jaringan kantor bisa
 *  memblokir SEBAGIAN saja (kasus nyata: 172.67.x timeout, Chrome jalan lewat IP lain) -- karena itu semuanya dicoba. */
async function dohAll(host: string): Promise<string[]> {
	const list = String(process.env.KD_AGENT_DOH || "").trim() ? String(process.env.KD_AGENT_DOH).split(",").map((x) => x.trim()) : DOH; // untuk tes
	for (const base of list) {
		try {
			const [v4, v6] = await Promise.all([dohQuery(base, host, "A"), dohQuery(base, host, "AAAA").catch(() => [] as string[])]);
			if (v4.length || v6.length) return [...v4, ...v6];
		} catch {
			/* coba penyedia berikutnya */
		}
	}
	return [];
}
function sysAll(host: string): Promise<string[]> {
	return new Promise((r) => sysLookup(host, { all: true }, (err, addrs) => r(err ? [] : addrs.sort((x, y) => x.family - y.family).map((x) => x.address))));
}

/** IP untuk host: DoH dulu (anti DNS ISP dibelokkan), lalu DNS Windows. Urutan: IP yang terakhir berhasil, IPv4, IPv6. */
export async function resolveHost(host: string): Promise<Resolved> {
	if (isIP(host) || host === "localhost") return { ips: [host === "localhost" ? "127.0.0.1" : host], via: "system", at: Date.now() };
	let r = cache.get(host);
	if (!r || Date.now() - r.at >= CACHE_MS) {
		const useDoh = String(process.env.KD_AGENT_DOH_OFF || process.env.KD_AGENT_DNS || "").toLowerCase() !== "system";
		const doh = useDoh ? await dohAll(host) : [];
		if (doh.length) {
			r = { ips: doh, via: "doh", at: Date.now() };
			if (!warned.has(host)) {
				warned.add(host);
				const s = await sysAll(host);
				if (s.length && !s.some((ip) => doh.includes(ip))) onDiag(`DNS internet kantor membelokkan ${host} ke ${s[0]} (diblokir ISP); agen memakai DNS aman -> ${doh.join(", ")}.`);
			}
		} else {
			const s = await sysAll(host);
			if (!s.length) throw new Error(`Alamat ${host} tidak ditemukan (DNS). Cek internet kantor.`);
			r = { ips: s, via: "system", at: Date.now() };
		}
		cache.set(host, r);
	}
	const g = good.get(host);
	return g && r.ips.includes(g) ? { ...r, ips: [g, ...r.ips.filter((x) => x !== g)] } : r;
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

class ConnectFail extends Error {}
/** Sambungan keep-alive lama ternyata sudah ditutup server sebelum menjawab -> aman diulang sekali lewat sambungan baru. */
class StaleSocket extends Error {}

/** fetch pengganti untuk agen: DoH + coba SEMUA IP host (koneksi ditolak/timeout -> IP berikutnya) + tanpa ikut redirect +
 *  body di-decode + Set-Cookie terpisah. Pindah IP hanya bila sambungan belum terbentuk, jadi permintaan tidak pernah terkirim dua kali. */
export async function netFetch(url: string, init: RequestInit = {}, timeoutMs = ADMIN_TIMEOUT_MS): Promise<Response> {
	const u = new URL(url);
	if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Protokol tidak didukung: " + u.protocol);
	const host = u.hostname.replace(/^\[|\]$/g, "");
	const fails: string[] = [];
	for (let round = 0; round < 2; round++) {
		if (round) await new Promise((r) => setTimeout(r, 1500));
		const { ips } = await resolveHost(host);
		for (const ip of ips) {
			try {
				let res: Response;
				try {
					res = await requestVia(u, host, ip, init, timeoutMs);
				} catch (e) {
					if (!(e instanceof StaleSocket)) throw e;
					res = await requestVia(u, host, ip, init, timeoutMs, true);
				}
				if (!isIP(host)) {
					if (fails.length && good.get(host) !== ip && Date.now() - (switchLogAt.get(host) ?? 0) > SWITCH_LOG_MS) {
						switchLogAt.set(host, Date.now());
						onDiag(`${host}: ${fails.join(", ")} tidak bisa disambung dari jaringan ini; memakai ${ip} (sambungan dipertahankan).`);
					}
					good.set(host, ip);
				}
				return res;
			} catch (e) {
				if (!(e instanceof ConnectFail) && !(e instanceof StaleSocket)) throw e;
				fails.push(`${ip} (${e.message})`);
				if (good.get(host) === ip) good.delete(host);
			}
		}
	}
	const uniq = [...new Set(fails)];
	throw new Error(
		uniq.length > 1
			? `Tidak bisa tersambung ke ${host} lewat semua alamatnya (${uniq.join("; ")}). Jaringan kantor kemungkinan memblokir/memutus alamat ini.`
			: `Tidak bisa tersambung ke ${host}: ${uniq.join("; ")}`,
	);
}

function requestVia(u: URL, host: string, ip: string, init: RequestInit, timeoutMs: number, fresh = false): Promise<Response> {
	const mod = u.protocol === "https:" ? https : http;
	const fam = isIP(ip) || 4;
	const lookup: LookupFunction = (_h, opts, cb) => {
		if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: ip, family: fam }]);
		else cb(null, ip, fam);
	};
	const headers: Record<string, string> = {};
	new Headers(init.headers).forEach((v, k) => (headers[k] = v));
	if (!headers["accept-encoding"]) headers["accept-encoding"] = "gzip, deflate, br";
	const body = bodyOf(init.body);
	if (body && !headers["content-length"]) headers["content-length"] = String(body.length);
	const method = String(init.method || "GET").toUpperCase();
	return new Promise<Response>((resolve, reject) => {
		let connected = false;
		const req = mod.request(
			{ protocol: u.protocol, hostname: host, servername: isIP(host) ? undefined : host, port: u.port || undefined, path: u.pathname + u.search, method, headers, lookup, family: fam, timeout: timeoutMs, agent: fresh ? false : poolFor(u.protocol === "https:", ip) },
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
		const connTimer = setTimeout(() => {
			if (!connected) req.destroy(new ConnectFail(`tidak menjawab ${Math.round(CONNECT_TIMEOUT_MS / 1000)} dtk`));
		}, CONNECT_TIMEOUT_MS);
		req.on("socket", (sock) => {
			const ok = () => {
				connected = true;
				clearTimeout(connTimer);
			};
			if ((sock as { connecting?: boolean }).connecting === false && !sock.destroyed) ok();
			else sock.once("connect", ok);
		});
		req.on("timeout", () => req.destroy(new Error(`Tidak ada jawaban dari ${host} dalam ${Math.round(timeoutMs / 1000)} dtk`)));
		let gotResponse = false;
		req.on("response", () => (gotResponse = true));
		req.on("error", (e: Error & { code?: string }) => {
			clearTimeout(connTimer);
			if (e instanceof ConnectFail) return reject(e);
			if (req.reusedSocket && !gotResponse && /^(ECONNRESET|EPIPE|ECONNABORTED)$/.test(String(e.code))) return reject(new StaleSocket(String(e.code)));
			if (!connected && /^(ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EADDRNOTAVAIL|EAI_AGAIN)$/.test(String(e.code))) return reject(new ConnectFail(String(e.code)));
			reject(e);
		});
		req.on("close", () => clearTimeout(connTimer));
		if (init.signal) init.signal.addEventListener("abort", () => req.destroy(new Error("dibatalkan")), { once: true });
		if (body) req.write(body);
		req.end();
	});
}

/** fetch ke admin website: LANGSUNG dari laptop (IP kantor), tanpa proxy. */
export function adminFetch(url: string, init: RequestInit = {}, timeoutMs = ADMIN_TIMEOUT_MS): Promise<Response> {
	return netFetch(url, init, timeoutMs);
}
