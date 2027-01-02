// fetch ke admin untuk AGEN LAPTOP: LANGSUNG dari laptop (IP kantor), tanpa proxy. Bentuk Response disamakan dengan runner
// GitHub (curl): redirect TIDAK diikuti (adminReq yang mengurus), header content-encoding/length dibuang karena body sudah
// di-decode, dan tiap Set-Cookie dipertahankan terpisah (PHPSESSID baru dari admin tidak boleh tergabung/hilang).
export const ADMIN_TIMEOUT_MS = 30_000;

export async function adminFetch(url: string, init: RequestInit = {}, timeoutMs = ADMIN_TIMEOUT_MS): Promise<Response> {
	const r = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
	const headers = new Headers();
	r.headers.forEach((v, k) => {
		if (/^(content-encoding|content-length|transfer-encoding|set-cookie)$/i.test(k)) return;
		headers.append(k, v);
	});
	for (const c of r.headers.getSetCookie?.() ?? []) headers.append("set-cookie", c);
	const body = r.status === 204 || r.status === 304 || r.status < 200 ? null : new Uint8Array(await r.arrayBuffer());
	return new Response(body, { status: r.status, headers });
}
