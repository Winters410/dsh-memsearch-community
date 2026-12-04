/**
 * The human-facing conversation archive: `<root>/<YYYY.MM.DD>/<session title>.txt`.
 *
 * One folder per day, one text file per session, named after the session title
 * so a title change in DSH renames the file too. Turns are appended with a
 * timestamp header; the vector-search journal in `~/.memsearch/memory` stays the
 * machine-readable copy.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

const pad = (n) => String(n).padStart(2, "0");

/** `2026.12.04` — the folder name for a local date. */
export function dayName(date = new Date()) {
  return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}`;
}

export function dayStamp(date = new Date()) {
  return `${dayName(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Windows-safe file name from a session title. */
export function safeFileBase(title, fallback) {
  const cleaned = String(title || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/, "")
    .trim();
  const base = cleaned || fallback || "未命名会话";
  return base.length > 80 ? base.slice(0, 80).trim() : base;
}

/**
 * Escape timestamp-looking lines inside captured text.
 *
 * `appendTurn` separates turns with a line that starts with `[YYYY.MM.DD HH:MM]`.
 * A reply that quotes such a line — an example, another archive, a log — would
 * read as a turn boundary and split one exchange into several. Prefixing the
 * line with a backslash keeps it visible but no longer a separator.
 */
export function defuseStamps(text) {
  return String(text).replace(/^(\[\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}\])/gm, "\\$1");
}

export class Archive {
  constructor(root) {
    this.root = root;
    this.statePath = join(root, ".dsh-memsearch-state.json");
    this.state = this.#load();
  }

  #load() {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8"));
      const state = parsed && typeof parsed === "object" ? parsed : {};
      // A hand-edited or older state file may lack either container; normalise
      // so callers can index into `sessions` and `flags` without guarding.
      if (!state.sessions || typeof state.sessions !== "object") state.sessions = {};
      if (!state.flags || typeof state.flags !== "object") state.flags = {};
      return state;
    } catch {
      return { sessions: {}, flags: {} };
    }
  }

  save() {
    try {
      mkdirSync(this.root, { recursive: true });
      writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), "utf8");
    } catch {
      /* state is best-effort */
    }
  }

  /** Point the archive at another root, keeping the flags already recorded. */
  relocate(root) {
    const previous = this.state;
    this.root = root;
    this.statePath = join(root, ".dsh-memsearch-state.json");
    this.state = this.#load();
    if (previous && previous.flags) {
      this.state.flags = { ...previous.flags, ...(this.state.flags || {}) };
    }
    this.ensureRoot();
    this.save();
    return this.root;
  }

  ensureRoot() {
    mkdirSync(this.root, { recursive: true });
    return this.root;
  }

  countsAsFlag(name) {
    return Boolean(this.state.flags[name]);
  }

  setFlag(name, value = true) {
    this.state.flags[name] = value;
    this.save();
  }

  dayDir(day) {
    const dir = join(this.root, day);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Day folders currently on disk, oldest first. */
  listDays() {
    try {
      return readdirSync(this.root)
        .filter((name) => /^\d{4}\.\d{2}\.\d{2}$/.test(name) && statSync(join(this.root, name)).isDirectory())
        .sort();
    } catch {
      return [];
    }
  }

  /**
   * Pick the file a session owns inside `dir` for `base`.
   *
   * One file per session per day: when another session already claimed the name,
   * fall back to `base (2).txt`, `base (3).txt`, and so on instead of appending
   * two conversations into one file. `selfPath` is the caller's current file: it
   * counts as free because the caller is about to move away from it.
   */
  #claimName(dir, base, sessionId, selfPath) {
    const owner = new Map();
    for (const [id, record] of Object.entries(this.state.sessions)) {
      if (record && record.path) owner.set(record.path, id);
    }
    for (let n = 1; n < 1000; n++) {
      const candidate = join(dir, n === 1 ? `${base}.txt` : `${base} (${n}).txt`);
      if (candidate === selfPath) return candidate;
      if (!existsSync(candidate)) return candidate;
      const holder = owner.get(candidate);
      if (holder === undefined || holder === sessionId) return candidate;
    }
    return join(dir, `${base} (${Date.now()}).txt`);
  }

  /**
   * Append one exchange. Returns the file path, renaming an existing file when
   * the session title changed since the last write.
   */
  appendTurn({ sessionId, title, date = new Date(), userText, assistantText }) {
    this.ensureRoot();
    const day = dayName(date);
    const dir = this.dayDir(day);
    const base = safeFileBase(title, `会话-${String(sessionId).slice(-6)}`);

    const record = this.state.sessions[sessionId];
    let target = this.#claimName(dir, base, sessionId);

    // The session already owns a file from earlier today; keep appending to it,
    // renaming only when the title changed.
    if (record && record.day === day && existsSync(record.path)) {
      const desired = target;
      if (record.path !== desired) {
        try {
          if (!existsSync(desired)) {
            renameSync(record.path, desired);
            target = desired;
          } else {
            target = record.path;
          }
        } catch {
          target = record.path;
        }
      } else {
        target = record.path;
      }
    }

    const block = [
      `[${dayStamp(date)}]`,
      `[User]: ${defuseStamps(userText)}`,
      `[DSH]: ${defuseStamps(assistantText || "(无回答)")}`,
      "",
    ].join("\n");
    appendFileSync(target, block, "utf8");
    this.state.sessions[sessionId] = { path: target, day, title: base };
    this.save();
    return target;
  }

  /** Rename a session's file after a title change. */
  renameForTitle(sessionId, title) {
    const record = this.state.sessions[sessionId];
    if (!record || !existsSync(record.path)) return null;
    const dir = join(this.root, record.day);
    const base = safeFileBase(title, `会话-${String(sessionId).slice(-6)}`);
    const previous = record.path;
    const target = this.#claimName(dir, base, sessionId, previous);
    if (target === previous) {
      record.title = base;
      this.save();
      return previous;
    }
    // Never let a rename replace another session's file: Windows overwrites.
    if (existsSync(target)) return previous;
    try {
      renameSync(previous, target);
    } catch {
      return previous;
    }
    record.path = target;
    record.title = base;
    this.save();
    return target;
  }

  #pruneEmpty(oldPath) {
    try {
      const dir = oldPath.slice(0, oldPath.lastIndexOf("\\") >= 0 ? oldPath.lastIndexOf("\\") : oldPath.lastIndexOf("/"));
      if (dir && readdirSync(dir).length === 0) {
        /* leave the empty day folder; it is harmless and keeps the count visible */
      }
    } catch {
      /* ignore */
    }
  }
}
