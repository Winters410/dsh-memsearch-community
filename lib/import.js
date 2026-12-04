/**
 * Import conversations that happened before the plugin was installed.
 *
 * DSH keeps every session as `session.v4.jsonl.zstd` under `~/.dsh/sessions`.
 * Each log is decompressed, real user prompts are paired with the final answer
 * of their turn, and the result lands in the same day-folder archive the live
 * capture uses. Files are named after the session title recorded in the log.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import os from "node:os";
import { zstdDecompressSync } from "node:zlib";

const INJECTED_TEXT = /^\s*(<system-reminder>|Time sampled while preparing)/;

function textOf(message) {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function payloadOf(data) {
  if (data && typeof data === "object" && data.message && typeof data.message === "object") return data.message;
  return data;
}

/**
 * Every exchange of a session log, in order:
 * [{ time, userText, assistantText, title }]
 */
export function readSessionLog(events) {
  const exchanges = [];
  let title = "";
  let pending = null;

  const flush = () => {
    if (pending) {
      exchanges.push(pending);
      pending = null;
    }
  };

  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "session/title" && event.data && typeof event.data.title === "string") {
      title = event.data.title;
      continue;
    }
    if (event.type === "user/message") {
      const source = event.data && event.data.source;
      if (source && source.kind !== "user") continue;
      const text = textOf(payloadOf(event.data));
      if (!text || INJECTED_TEXT.test(text)) continue;
      flush();
      pending = { time: event.time, userText: text, assistantText: "", title };
      continue;
    }
    if (event.type === "assistant/message" && pending) {
      const text = textOf(payloadOf(event.data));
      if (text) pending.assistantText = text; // last text of the turn wins
    }
  }
  flush();

  const finalTitle = title || exchanges.find((e) => e.userText)?.userText?.slice(0, 40) || "";
  return exchanges
    .filter((e) => e.userText && e.userText.length >= 10 && e.assistantText)
    .map((e) => ({ ...e, title: title || finalTitle }));
}

function decompress(file) {
  const buf = readFileSync(file);
  try {
    return zstdDecompressSync(buf).toString("utf8");
  } catch {
    return null;
  }
}

/** Session logs under a DSH home directory. */
export function listSessionLogs(dshHome = join(os.homedir(), ".dsh")) {
  const root = join(dshHome, "sessions");
  const found = [];
  if (!existsSync(root)) return found;
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) walk(full);
      else if (name === "session.v4.jsonl.zstd") found.push(full);
    }
  };
  walk(root);
  return found;
}

/**
 * Import every log into the archive. Returns a summary instead of throwing so
 * the caller can report partial success.
 */
export function importHistory(archive, { minPromptLength = 10, maxCaptureChars = 8000, limit } = {}) {
  const summary = { logs: 0, imported: 0, written: 0, skipped: 0, errors: 0 };
  const logs = listSessionLogs();
  summary.logs = logs.length;

  for (const log of (limit ? logs.slice(0, limit) : logs)) {
    let raw;
    try { raw = decompress(log); } catch { summary.errors++; continue; }
    if (!raw) { summary.errors++; continue; }

    const events = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try { events.push(JSON.parse(line)); } catch { /* skip */ }
    }

    let exchanges = [];
    try { exchanges = readSessionLog(events); } catch { summary.errors++; continue; }
    const sessionId = basename(join(log, ".."));
    const title = exchanges[0]?.title || sessionId.slice(-6);

    for (const ex of exchanges) {
      if (ex.userText.length < minPromptLength) { summary.skipped++; continue; }
      const date = new Date(typeof ex.time === "number" ? ex.time : Date.now());
      try {
        archive.appendTurn({
          sessionId,
          title,
          date,
          userText: ex.userText.slice(0, maxCaptureChars),
          assistantText: (ex.assistantText || "").slice(0, maxCaptureChars),
        });
        summary.imported++;
      } catch {
        summary.errors++;
      }
    }
    summary.written++;
  }

  return summary;
}
