// LiveHub: satu Durable Object yang memegang WebSocket semua panel yang sedang terbuka. HANYA mengirim sinyal ("ada broadcast baru"),
// tidak pernah isi pesan -> browser lalu mengambil isinya lewat /api dengan sesi yang sah. Memakai WebSocket Hibernation:
// selama tidak ada sinyal objek ini tidur (tanpa biaya durasi) dan ping/pong dijawab runtime tanpa membangunkannya.
// Tiap deploy memutus semua socket; browser menyambung lagi sendiri sekaligus mengecek versi panel (ui-src/Fixes.html).
// Kelas polos (bukan `extends DurableObject`) supaya src/index.ts tetap bisa dimuat test di Node.
import { requireSession } from "../api/auth";

const HUB_NAME = "main";

export class LiveHub {
	constructor(private readonly state: DurableObjectState) {
		this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
			const pair = new WebSocketPair();
			this.state.acceptWebSocket(pair[1]);
			return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": "kd" } });
		}
		const msg = await request.text();
		let sent = 0;
		for (const ws of this.state.getWebSockets()) {
			try {
				ws.send(msg);
				sent++;
			} catch {
				/* socket sudah putus */
			}
		}
		return Response.json({ sent });
	}

	webSocketMessage(): void {
		/* klien hanya mengirim "ping" (dijawab otomatis); pesan lain diabaikan */
	}

	webSocketClose(ws: WebSocket): void {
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
	try {
		await requireSession(env, token ?? "", { ignoreMaintenance: true, allowBot: true });
	} catch {
		return new Response("Sesi tidak valid.", { status: 401 });
	}
	// Hanya header upgrade yang diteruskan: token tidak ikut ke Durable Object.
	return env.HUB.get(env.HUB.idFromName(HUB_NAME)).fetch("https://hub/ws", { headers: { upgrade: "websocket" } });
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
