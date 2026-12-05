/**
 * The human-facing conversation archive.
 *
 * Layout: `<root>/<YYYY.MM.DD>/<session title>/<session title>.txt`
 *
 * One folder per day, one folder per session title inside it, and one or more
 * text files inside that. When a file reaches `maxBytes` the next turn opens a
 * numbered continuation, `<title>（2）.txt`, then `（3）`, and so on. Readers walk
 * the day folder, then the title folder, then every `.txt` in it.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const pad = (n) => String(n).padStart(2, "0");

/** `2026.12.04` — the folder name for a local date. */
export function dayName(date = new Date()) {
  return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}`;
}

export function dayStamp(date = new Date()) {
  return `${dayName(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Windows-safe name from a session title. */
export function safeFileBase(title, fallback) {
  const cleaned = String(title || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/, "")
    .trim();
  const base = cleaned || fallback || "未命名会话";
  return base.length > 80 ? base.slice(0, 80).trim() : base;
}

/** `base.txt`, `base（2）.txt`, `base（3）.txt` … */
export function volumeName(base, index) {
  return index <= 1 ? `${base}.txt` : `${base}（${index}）.txt`;
}

/** Matches `base.txt` or `base（n）.txt`, returning n (1 when unnumbered). */
export function volumeIndexOf(fileName, base) {
  if (fileName === `${base}.txt`) return 1;
  const m = fileName.match(new RegExp(`^${escapeRegExp(base)}（(\\d+)）\\.txt$`));
  return m ? Number(m[1]) : 0;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Escape timestamp-looking lines inside captured text.
 *
 * `appendTurn` separates turns with a line that starts with `[YYYY.MM.DD HH:MM]`.
 * A reply that quotes such a line — an example, another archive, a log — would
 * read as a turn boundary and split one exchange into several.
 */
export function defuseStamps(text) {
  return String(text).replace(/^(\[\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}\])/gm, "\\$1");
}

export class Archive {
  constructor(root, { maxBytes = 512 * 1024 } = {}) {
    this.root = root;
    this.maxBytes = maxBytes;
    this.statePath = join(root, ".dsh-memsearch-state.json");
    this.state = this.#load();
  }

  #load() {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8"));
      const state = parsed && typeof parsed === "object" ? parsed : {};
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

  /** `<root>/<day>/<base>` — the folder holding one session's volumes. */
  sessionDir(day, base) {
    const dir = join(this.dayDir(day), base);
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

  /** Every text file of a session folder, in volume order. */
  volumes(day, base) {
    const dir = join(this.root, day, base);
    try {
      return readdirSync(dir)
        .filter((f) => volumeIndexOf(f, base) > 0)
        .sort((a, b) => volumeIndexOf(a, base) - volumeIndexOf(b, base))
        .map((f) => join(dir, f));
    } catch {
      return [];
    }
  }

  #sizeOf(file) {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  }

  /**
   * Pick the volume a new block belongs in: keep filling the session's current
   * file while it stays under the limit, otherwise open the next volume.
   */
  #targetVolume(day, base, record, blockBytes) {
    const dir = this.sessionDir(day, base);
    const existing = this.volumes(day, base);

    if (record && record.day === day && record.path && existsSync(record.path)) {
      if (this.#sizeOf(record.path) + blockBytes <= this.maxBytes) return record.path;
    }

    if (existing.length === 0) return join(dir, volumeName(base, 1));
    const last = existing[existing.length - 1];
    if (this.#sizeOf(last) + blockBytes <= this.maxBytes) return last;
    const nextIndex = volumeIndexOf(last.split(/[\\/]/).pop(), base) + 1;
    return join(dir, volumeName(base, nextIndex));
  }

  /**
   * Append one exchange and return the file it went into.
   * Renames the session folder and its volumes when the title changed.
   */
  appendTurn({ sessionId, title, date = new Date(), userText, assistantText }) {
    this.ensureRoot();
    const day = dayName(date);
    const base = safeFileBase(title, `会话-${String(sessionId).slice(-6)}`);

    const block = [
      `[${dayStamp(date)}]`,
      `[User]: ${defuseStamps(userText)}`,
      `[DSH]: ${defuseStamps(assistantText || "(无回答)")}`,
      "",
    ].join("\n");

    const record = this.state.sessions[sessionId];
    // A title change moves the whole session into its new folder first.
    if (record && record.title && record.title !== base && record.path && existsSync(record.path)) {
      this.renameForTitle(sessionId, base);
    }

    const target = this.#targetVolume(day, base, this.state.sessions[sessionId], Buffer.byteLength(block, "utf8"));
    appendFileSync(target, block, "utf8");
    this.state.sessions[sessionId] = { path: target, day, title: base };
    this.save();
    return target;
  }

  /** Move a session's folder and volumes after a title change. */
  renameForTitle(sessionId, title) {
    const record = this.state.sessions[sessionId];
    if (!record || !record.path || !existsSync(record.path)) return null;

    const currentBase = record.title || record.path.split(/[\\/]/).slice(-2)[0];
    const nextBase = safeFileBase(title, currentBase);
    if (nextBase === currentBase) return record.path;

    const day = record.day;
    const fromDir = join(this.root, day, currentBase);
    let toDir = join(this.root, day, nextBase);

    try {
      if (existsSync(fromDir)) {
        if (existsSync(toDir)) {
          // Another session already uses this title today: keep folders apart.
          let n = 2;
          while (existsSync(`${toDir}（${n}）`)) n++;
          toDir = `${toDir}（${n}）`;
        }
        renameSync(fromDir, toDir);
      } else {
        mkdirSync(toDir, { recursive: true });
      }

      // Rename the volumes to the new base name, keeping their numbers.
      for (const file of readdirSync(toDir)) {
        const index = volumeIndexOf(file, currentBase);
        if (index === 0) continue;
        const next = volumeName(nextBase, index);
        if (next === file) continue;
        const target = join(toDir, next);
        if (existsSync(target)) continue;
        renameSync(join(toDir, file), target);
      }

      const volumes = readdirSync(toDir).filter((f) => volumeIndexOf(f, nextBase) > 0);
      const first = volumes.sort((a, b) => volumeIndexOf(a, nextBase) - volumeIndexOf(b, nextBase))[0];
      record.path = first ? join(toDir, first) : join(toDir, volumeName(nextBase, 1));
      record.title = nextBase;
      this.save();
      return record.path;
    } catch {
      return record.path;
    }
  }

  /**
   * Move files written by the flat layout (`<day>/<title>.txt`) into the folder
   * layout. Runs once; safe to call on every start.
   */
  migrateLayout() {
    if (this.countsAsFlag("layoutMigrated")) return 0;
    let moved = 0;
    for (const day of this.listDays()) {
      const dir = join(this.root, day);
      let entries;
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of entries) {
        const full = join(dir, name);
        try {
          if (!statSync(full).isFile() || !name.endsWith(".txt")) continue;
        } catch {
          continue;
        }
        const base = name.slice(0, -4);
        const targetDir = join(dir, base);
        mkdirSync(targetDir, { recursive: true });
        const target = join(targetDir, name);
        try {
          if (!existsSync(target)) renameSync(full, target);
          moved++;
        } catch {
          /* leave it in place */
        }
      }
    }
    this.setFlag("layoutMigrated", true);
    return moved;
  }
}
