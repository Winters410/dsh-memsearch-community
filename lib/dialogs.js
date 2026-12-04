/**
 * Native dialogs for the host operating system.
 *
 * DeepSeek Harness exposes no modal API to Host plugins, so the plugin asks the
 * desktop directly: Windows uses WinForms through PowerShell, macOS uses
 * AppleScript, and Linux falls back to zenity/kdialog when present. Every entry
 * point returns a result object instead of throwing, and resolves to
 * `{ ok: false, reason }` when no prompt could be shown, so the caller can fall
 * back to configuration or a session message.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

const DIALOG_TIMEOUT = 180000;

function run(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: DIALOG_TIMEOUT, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;

/**
 * Run a PowerShell script from a UTF-8 file.
 *
 * Passing Chinese through `-Command` depends on the console code page and can
 * arrive mojibake; a BOM-prefixed `.ps1` hands the text to PowerShell as UTF-8.
 */
async function runPowerShell(script) {
  const dir = mkdtempSync(join(os.tmpdir(), "dsh-memsearch-dialog-"));
  const file = join(dir, "dialog.ps1");
  try {
    writeFileSync(file, "\uFEFF" + script, "utf8");
    return await run("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", file]);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* temp dir cleanup is best effort */
    }
  }
}

/** Yes/No message box. Resolves { ok, answer: true|false } or { ok: false, reason }. */
export async function askYesNo({ title, message, yes = "是", no = "否" }) {
  if (process.platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
      `$r = [System.Windows.Forms.MessageBox]::Show(${psQuote(message)}, ${psQuote(title)}, 'YesNo', 'Question', 'Button1')`,
      "if ($r -eq 'Yes') { Write-Output 'YES' } else { Write-Output 'NO' }",
    ].join("\n");
    const res = await runPowerShell(script);
    if (res.err) return { ok: false, reason: res.err.message };
    const out = res.stdout.trim();
    if (out === "YES") return { ok: true, answer: true };
    if (out === "NO") return { ok: true, answer: false };
    return { ok: false, reason: "no answer" };
  }
  if (process.platform === "darwin") {
    const script = `display dialog ${JSON.stringify(message)} with title ${JSON.stringify(title)} buttons {${JSON.stringify(no)}, ${JSON.stringify(yes)}} default button ${JSON.stringify(yes)}`;
    const res = await run("osascript", ["-e", script]);
    if (res.err) return { ok: false, reason: res.err.message };
    return { ok: true, answer: res.stdout.includes(yes) };
  }
  const res = await run("zenity", ["--question", `--title=${title}`, `--text=${message}`, `--ok-label=${yes}`, `--cancel-label=${no}`]);
  if (res.err) return { ok: false, reason: res.err.message };
  return { ok: true, answer: true };
}

/** Folder picker. Resolves { ok, path } or { ok: false, reason }. */
export async function pickFolder({ title, initial }) {
  if (process.platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
      "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
      `$d.Description = ${psQuote(title)}`,
      "$d.ShowNewFolderButton = $true",
      initial ? `if (Test-Path ${psQuote(initial)}) { $d.SelectedPath = ${psQuote(initial)} }` : "",
      "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }",
    ].filter(Boolean).join("\n");
    const res = await runPowerShell(script);
    if (res.err) return { ok: false, reason: res.err.message };
    const picked = res.stdout.trim();
    return picked ? { ok: true, path: picked } : { ok: false, reason: "cancelled" };
  }
  if (process.platform === "darwin") {
    const res = await run("osascript", ["-e", 'POSIX path of (choose folder with prompt "' + title + '")']);
    if (res.err) return { ok: false, reason: res.err.message };
    return { ok: true, path: res.stdout.trim() };
  }
  const res = await run("zenity", ["--file-selection", "--directory", `--title=${title}`]);
  if (res.err) return { ok: false, reason: res.err.message };
  return { ok: true, path: res.stdout.trim() };
}

/** Open a folder in the desktop file manager. */
export async function openFolder(path) {
  if (process.platform === "win32") return run("explorer.exe", [path]);
  if (process.platform === "darwin") return run("open", [path]);
  return run("xdg-open", [path]);
}

export function defaultDataRoot() {
  return join(realHome(), "Documents", "DSH对话数据");
}

/**
 * Home directory that actually exists on disk.
 *
 * Launchers can hand the process a mojibake `USERPROFILE`; `os.homedir()` then
 * points at a path like `C:\Users\??\...` that was never created.
 */
export function realHome() {
  const candidates = [process.env.USERPROFILE, process.env.HOME, os.homedir()].filter(Boolean);
  for (const candidate of candidates) {
    if (/[\uFFFD]/.test(candidate)) continue;
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return os.homedir();
}
