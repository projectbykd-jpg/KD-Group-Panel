// LiveHub: satu Durable Object yang memegang WebSocket semua panel yang sedang terbuka. Dua jenis kiriman:
// - pokeAll: sinyal tanpa isi ke semua panel ("ada broadcast baru") -> browser mengambil isinya lewat /api.
// - pushUsers: isi pesan KD Chat, HANYA ke socket milik sesi penerima yang saat itu masih sah (dicek ke database setiap kirim, jadi akun
//   yang dikeluarkan / dinonaktifkan langsung berhenti menerima walau socket-nya masih terbuka). Memakai WebSocket Hibernation:
// selama tidak ada sinyal objek ini tidur (tanpa biaya durasi) dan ping/pong dijawab runtime tanpa membangunkannya.
// Tiap deploy memutus semua socket; browser menyambung lagi sendiri sekaligus mengecek versi panel (ui-src/Fixes.html).
// Kelas polos (bukan `extends DurableObject`) supaya src/index.ts tetap bisa dimuat test di Node.
import { requireSession } from "../api/auth";
import { guardSession } from "./sec-guard";
import { deliverPush } from "./webpush";

const HUB_NAME = "main";

export class LiveHub {
	private readonly typed = new WeakMap<WebSocket, number>();
	constructor(private readonly state: DurableObjectState) {
		this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
			const pair = new WebSocketPair();
			const uid = Number(request.headers.get("x-kd-u")) || 0;
			const first = !this.socketsOf(uid).length;
			this.state.acceptWebSocket(pair[1], [request.headers.get("x-kd-h") ?? ""]);
			pair[1].serializeAttachment(uid);
			if (first) this.send(this.state.getWebSockets(), JSON.stringify({ t: "on", u: uid, v: 1 }));
			return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": "kd" } });
		}
		const path = new URL(request.url).pathname;
		if (path === "/online") return Response.json([...new Set(this.state.getWebSockets().map((ws) => Number(ws.deserializeAttachment()) || 0))]);
		if (path === "/webpush") return Response.json(await deliverPush(await request.json()));
		let msg = await request.text();
		let sockets: WebSocket[];
		if (path === "/push") {
			const b = JSON.parse(msg) as { to: string[]; msg: string };
			msg = b.msg;
			sockets = b.to.flatMap((h) => this.state.getWebSockets(h));
		} else sockets = this.state.getWebSockets();
		return Response.json({ sent: this.send(sockets, msg) });
	}

	private socketsOf(uid: number, except?: WebSocket): WebSocket[] {
		return this.state.getWebSockets().filter((ws) => ws !== except && Number(ws.deserializeAttachment()) === uid);
	}

	private send(sockets: WebSocket[], msg: string): number {
		let sent = 0;
		for (const ws of sockets) {
			try {
				ws.send(msg);
				sent++;
			} catch {
				/* socket sudah putus */
			}
		}
		return sent;
	}

	/** "ping" dijawab otomatis. Satu-satunya pesan lain: tanda "sedang mengetik" {t:"ty", c, to, k}. Pengirimnya diambil dari socket (tidak bisa
	 *  dipalsukan), tidak menyentuh database, dan penerima hanya menampilkannya bila pengirim memang anggota percakapan itu (ui-src/Chat.html). */
	webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
		if (typeof data !== "string" || data.length > 4000) return;
		const uid = Number(ws.deserializeAttachment()) || 0, now = Date.now();
		if (!uid || now - (this.typed.get(ws) ?? 0) < 1500) return;
		try {
			const b = JSON.parse(data) as { t?: unknown; c?: unknown; to?: unknown; k?: unknown };
			if (b.t !== "ty" || !Array.isArray(b.to) || !Number.isSafeInteger(b.c)) return;
			this.typed.set(ws, now);
			const to = new Set(b.to.slice(0, 300).map(Number));
			this.send(this.state.getWebSockets().filter((x) => { const u = Number(x.deserializeAttachment()); return u !== uid && to.has(u); }), JSON.stringify({ t: "ty", c: b.c, u: uid, k: b.k === 1 ? 1 : 0 }));
		} catch {
			/* bukan JSON: abaikan */
		}
	}

	webSocketClose(ws: WebSocket): void {
		// Perangkat terakhir akun ini tertutup -> beri tahu panel lain bahwa ia offline (status di KD Chat).
		const uid = Number(ws.deserializeAttachment()) || 0;
		if (uid && !this.socketsOf(uid, ws).length) this.send(this.state.getWebSockets().filter((x) => x !== ws), JSON.stringify({ t: "on", u: uid, v: 0 }));
		try {
			ws.close();
		} catch {
			/* sudah tertutup */
		}
	}
}

/** GET /ws (Upgrade). Token sesi dikirim lewat Sec-WebSocket-Protocol ("kd, t.<token>"), bukan URL, supaya tidak masuk log. */
export async function openLiveSocket(request: Request, env: Env): Promise<Response> {
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Perlu WebSocket.", { status: 426 });
	if (!env.HUB) return new Response("Real-time belum aktif.", { status: 503 });
	const token = (request.headers.get("sec-websocket-protocol") ?? "")
		.split(",")
		.map((x) => x.trim())
		.find((x) => x.startsWith("t."))
		?.slice(2);
	let uid = 0;
	try {
		if (await guardSession(env, request, token ?? "")) return new Response("Sesi tidak valid.", { status: 401 });
		uid = (await requireSession(env, token ?? "", { ignoreMaintenance: true, allowBot: true })).profile.id;
	} catch {
		return new Response("Sesi tidak valid.", { status: 401 });
	}
	// Token tidak ikut ke Durable Object: hanya id akun dan sidik jari tokennya.
	return env.HUB.get(env.HUB.idFromName(HUB_NAME)).fetch("https://hub/ws", { headers: { upgrade: "websocket", "x-kd-u": String(uid), "x-kd-h": await tokenTag(token!) } });
}

/** Kirim sinyal ke semua panel yang terbuka. Gagal = tidak fatal (panel tetap mengecek berkala). Mengembalikan jumlah panel terjangkau. */
export async function pokeAll(env: Env, type: string): Promise<number> {
	if (!env.HUB) return 0;
	try {
		const res = await env.HUB.get(env.HUB.idFromName(HUB_NAME)).fetch("https://hub/poke", { method: "POST", body: JSON.stringify({ t: type }), signal: AbortSignal.timeout(5000) });
		return ((await res.json()) as { sent: number }).sent;
	} catch (e) {
		console.error("hub poke gagal", e);
		return 0;
	}
}

export async function tokenTag(token: string): Promise<string> {
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
	return [...d.subarray(0, 12)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Sidik jari semua sesi yang masih berlaku milik akun AKTIF ini. */
export async function liveSessionTags(env: Env, uids: number[]): Promise<string[]> {
	const rows = (await env.DB
		.prepare(`SELECT s.token FROM users u JOIN sessions s ON s.username = u.username WHERE u.status = 'AKTIF' AND s.expires_at > ? AND u.id IN (SELECT value FROM json_each(?))`)
		.bind(Date.now(), JSON.stringify(uids)).all<{ token: string }>()).results ?? [];
	return Promise.all(rows.map((r) => tokenTag(r.token)));
}

/** Enkripsi + kirim Web Push di dalam Durable Object: jatah CPU & permintaan keluarnya terpisah dari permintaan pengguna. */
export async function hubWebPush(env: Env, job: Parameters<typeof deliverPush>[0]): ReturnType<typeof deliverPush> {
	return (await env.HUB.get(env.HUB.idFromName(HUB_NAME)).fetch("https://hub/webpush", { method: "POST", body: JSON.stringify(job), signal: AbortSignal.timeout(20000) })).json();
}

/** Kirim isi ke akun tertentu (semua perangkatnya). Hanya sesi yang masih berlaku & akun AKTIF. Gagal = tidak fatal. */
export async function pushUsers(env: Env, uids: number[], payload: unknown): Promise<void> {
	if (!env.HUB || !uids.length) return;
	try {
		const to = await liveSessionTags(env, uids);
		if (!to.length) return;
		await env.HUB.get(env.HUB.idFromName(HUB_NAME)).fetch("https://hub/push", { method: "POST", body: JSON.stringify({ to, msg: JSON.stringify(payload) }), signal: AbortSignal.timeout(5000) });
	} catch (e) {
		console.error("hub push gagal", e);
	}
}

/** Seperti pushUsers untuk beberapa isi berurutan (mis. beberapa pesan chat sekaligus): daftar sesi dibaca SEKALI. */
export async function pushUsersMany(env: Env, uids: number[], payloads: unknown[]): Promise<void> {
	if (!env.HUB || !uids.length || !payloads.length) return;
	try {
		const to = await liveSessionTags(env, uids);
		if (!to.length) return;
		const hub = env.HUB.get(env.HUB.idFromName(HUB_NAME));
		for (const p of payloads) await hub.fetch("https://hub/push", { method: "POST", body: JSON.stringify({ to, msg: JSON.stringify(p) }), signal: AbortSignal.timeout(5000) });
	} catch (e) {
		console.error("hub push gagal", e);
	}
}

/** Id akun yang panelnya sedang terbuka. */
export async function onlineUsers(env: Env): Promise<number[]> {
	if (!env.HUB) return [];
	try {
		return (await (await env.HUB.get(env.HUB.idFromName(HUB_NAME)).fetch("https://hub/online", { signal: AbortSignal.timeout(3000) })).json()) as number[];
	} catch {
		return [];
	}
}
