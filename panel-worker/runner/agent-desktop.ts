// Bagian "desktop" agen laptop di Windows: popup isi kunci, menjalankan agen TERSEMBUNYI (tanpa jendela/tab), popup bila ada
// masalah, dan menghentikan agen lama dengan aman. Semua lewat PowerShell bawaan Windows (-EncodedCommand: tidak terkena
// execution policy & tanpa masalah tanda kutip). Bila PowerShell/GUI tidak tersedia, pemanggil jatuh ke cara lama (konsol).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const IS_WIN = process.platform === "win32";

const enc = (script: string) => Buffer.from(script, "utf16le").toString("base64");
const psArgs = (script: string) => ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", enc(script)];
/** Teks aman di dalam string PowerShell berkutip tunggal. */
const psq = (s: string) => "'" + String(s).replace(/'/g, "''") + "'";

// ---------------------------------------------------------------------------------------------------------------------------
// Kunci: gabungkan kunci baru dengan yang lama. Kunci akun yang SAMA diganti (buat ulang kunci = kunci lama dicabut panel),
// kunci yang ditolak panel dibuang, kunci akun lain tetap (satu laptop melayani beberapa akun).
// ---------------------------------------------------------------------------------------------------------------------------
export type KeyInfo = { key: string; user?: string; bad?: boolean };
export function mergeAgentKeys(newKey: string, newUser: string | undefined, olds: KeyInfo[]): string[] {
	const keep = olds.filter((o) => o.key !== newKey && !o.bad && !(newUser && o.user === newUser)).map((o) => o.key);
	return [newKey, ...keep];
}

// ---------------------------------------------------------------------------------------------------------------------------
// Popup isi kunci. Kosong + Enter (atau hitung mundur habis) = pakai kunci lama. null = popup tidak tersedia.
// ---------------------------------------------------------------------------------------------------------------------------
export type KeyPopupResult = { action: "ok"; key: string } | { action: "cancel" } | null;
export function keyPopupScript(o: { message: string; waitSec: number; error?: string }): string {
	return `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$f = New-Object System.Windows.Forms.Form
$f.Text = 'KD Agen Laptop - Kunci agen'
$f.ClientSize = New-Object System.Drawing.Size(470, 190)
$f.StartPosition = 'CenterScreen'; $f.TopMost = $true; $f.ShowInTaskbar = $true; $f.FormBorderStyle = 'FixedDialog'; $f.MaximizeBox = $false; $f.MinimizeBox = $false
$f.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$l = New-Object System.Windows.Forms.Label
$l.SetBounds(14, 12, 442, 58); $l.Text = ${psq(o.message)}
$e = New-Object System.Windows.Forms.Label
$e.SetBounds(14, 70, 442, 18); $e.ForeColor = [System.Drawing.Color]::Firebrick; $e.Text = ${psq(o.error || "")}
$t = New-Object System.Windows.Forms.TextBox
$t.SetBounds(14, 92, 442, 24); $t.UseSystemPasswordChar = $true
$c = New-Object System.Windows.Forms.Label
$c.SetBounds(14, 124, 250, 40); $c.ForeColor = [System.Drawing.Color]::DimGray
$ok = New-Object System.Windows.Forms.Button
$ok.Text = 'OK (Enter)'; $ok.SetBounds(276, 150, 90, 28); $ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
$no = New-Object System.Windows.Forms.Button
$no.Text = 'Batal'; $no.SetBounds(372, 150, 84, 28); $no.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$f.Controls.AddRange(@($l, $e, $t, $c, $ok, $no)); $f.AcceptButton = $ok; $f.CancelButton = $no
$script:n = ${Math.max(0, Math.floor(o.waitSec))}
if ($script:n -gt 0) {
  $c.Text = "Otomatis pakai kunci lama dalam $($script:n) dtk"
  $tm = New-Object System.Windows.Forms.Timer; $tm.Interval = 1000
  $tm.Add_Tick({ if ($t.Text.Length -gt 0) { $tm.Stop(); $c.Text = ''; return }; $script:n--; $c.Text = "Otomatis pakai kunci lama dalam $($script:n) dtk"; if ($script:n -le 0) { $tm.Stop(); $f.DialogResult = [System.Windows.Forms.DialogResult]::OK; $f.Close() } })
  $tm.Start()
}
$f.Add_Shown({ $f.WindowState = 'Normal'; $f.Activate(); $f.BringToFront(); $t.Focus() })
$r = $f.ShowDialog()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write('OK:' + $t.Text.Trim()) } else { [Console]::Out.Write('CANCEL') }
`;
}
export function keyPopup(o: { message: string; waitSec: number; error?: string }): KeyPopupResult {
	if (!IS_WIN) return null;
	const script = keyPopupScript(o);
	try {
		// JANGAN windowsHide di sini: Windows menerapkan "sembunyi" dari STARTUPINFO ke jendela PERTAMA proses itu -- yaitu popup
		// kunci sendiri, sehingga popup terbuka tapi tak terlihat (laporan user 2 Jan 2027). PowerShell berbagi konsol kd-agent,
		// jadi tidak ada jendela konsol tambahan.
		const r = spawnSync("powershell.exe", psArgs(script), { encoding: "utf8", timeout: 15 * 60_000 });
		const out = String(r.stdout || "").trim();
		if (out.startsWith("OK:")) return { action: "ok", key: out.slice(3).trim() };
		if (out === "CANCEL") return { action: "cancel" };
		return null;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------------------------------------------------------
// Jalankan kd-agent.cmd --bg TERSEMBUNYI (tanpa jendela, tanpa tab Windows Terminal). true = perintah berhasil dikirim.
// ---------------------------------------------------------------------------------------------------------------------------
export function launchScript(cmdPath: string, dir: string, hidden: boolean): string {
	return `Start-Process -FilePath $env:ComSpec -ArgumentList ${psq(`/c ""${cmdPath}" --bg"`)} -WorkingDirectory ${psq(dir)}${hidden ? " -WindowStyle Hidden" : ""}`;
}
export function launchHidden(cmdPath: string, dir: string): boolean {
	if (!IS_WIN || !cmdPath) return false;
	// cmd /c ""C:\...\kd-agent.cmd" --bg"  (tanda kutip luar dibuang cmd, path berspasi tetap utuh)
	const script = launchScript(cmdPath, dir, true);
	try {
		return spawnSync("powershell.exe", psArgs(script), { windowsHide: true, timeout: 60_000 }).status === 0;
	} catch {
		return false;
	}
}

/** Cadangan bila mode tersembunyi gagal: jalankan agen di jendela biasa (seperti versi lama). */
export function launchVisible(cmdPath: string, dir: string): boolean {
	if (!IS_WIN || !cmdPath) return false;
	const script = launchScript(cmdPath, dir, false);
	try {
		return spawnSync("powershell.exe", psArgs(script), { windowsHide: true, timeout: 60_000 }).status === 0;
	} catch {
		return false;
	}
}

/** Jendela log langsung (ikut bertambah) -- untuk melihat apa yang dikerjakan agen tersembunyi. */
export function openLogWindow(logFile: string): void {
	if (!IS_WIN) return;
	const inner = `$host.UI.RawUI.WindowTitle = 'KD Agen Laptop - log (boleh ditutup, agen tetap jalan)'; Get-Content -LiteralPath ${psq(logFile)} -Encoding UTF8 -Tail 60 -Wait`;
	const script = `Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile', '-NoExit', '-EncodedCommand', ${psq(enc(inner))})`;
	try {
		spawn("powershell.exe", psArgs(script), { windowsHide: true, detached: true, stdio: "ignore" }).unref();
	} catch {
		/* hanya bantuan */
	}
}

/** Popup peringatan (tidak menahan agen). Ya = buka jendela log. */
export function notifyScript(title: string, message: string, logFile: string): string {
	const inner = `$host.UI.RawUI.WindowTitle = 'KD Agen Laptop - log (boleh ditutup, agen tetap jalan)'; Get-Content -LiteralPath ${psq(logFile)} -Encoding UTF8 -Tail 60 -Wait`;
	return `
Add-Type -AssemblyName System.Windows.Forms
$w = New-Object System.Windows.Forms.Form; $w.TopMost = $true
$r = [System.Windows.Forms.MessageBox]::Show($w, ${psq(message + "\n\nBuka log agen sekarang?")}, ${psq(title)}, 'YesNo', 'Warning')
if ($r -eq 'Yes') { Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile', '-NoExit', '-EncodedCommand', ${psq(enc(inner))}) }
`;
}
export function notifyPopup(title: string, message: string, logFile: string): void {
	if (!IS_WIN) return;
	const script = notifyScript(title, message, logFile);
	try {
		// tanpa windowsHide (alasan sama dengan popup kunci); detached = tanpa konsol, tidak menahan agen
		spawn("powershell.exe", psArgs(script), { detached: true, stdio: "ignore" }).unref();
	} catch {
		/* hanya bantuan */
	}
}

// ---------------------------------------------------------------------------------------------------------------------------
// Hentikan agen lama (pid dari kd-agent.pid). DIPASTIKAN dulu bahwa proses itu memang kd-agent (baris perintahnya memuat
// "kd-agent"), supaya PID yang sudah dipakai program lain setelah restart Windows tidak ikut dimatikan.
// ---------------------------------------------------------------------------------------------------------------------------
export function stopPreviousAgent(pidFile: string): boolean {
	if (!IS_WIN || !existsSync(pidFile)) return false;
	let p: { cmd?: number; node?: number } = {};
	try {
		p = JSON.parse(readFileSync(pidFile, "utf8"));
	} catch {
		return false;
	}
	const pids = [p.cmd, p.node].filter((x): x is number => Number.isInteger(x) && (x as number) > 0 && x !== process.pid && x !== process.ppid);
	if (!pids.length) return false;
	const script = stopScript(pids);
	try {
		const r = spawnSync("powershell.exe", psArgs(script), { encoding: "utf8", windowsHide: true, timeout: 60_000 });
		try {
			writeFileSync(pidFile, "{}");
		} catch {
			/* abaikan */
		}
		return String(r.stdout || "").trim().length > 0;
	} catch {
		return false;
	}
}
export function stopScript(pids: number[]): string {
	return `
$ids = @(${pids.filter((x) => Number.isInteger(x)).join(",")})
foreach ($id in $ids) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
  if ($p -and $p.CommandLine -and $p.CommandLine -match 'kd-agent') { & taskkill.exe /PID $id /T /F | Out-Null; [Console]::Out.Write("$id ") }
}`;
}
export const _psArgsForTest = psArgs;
