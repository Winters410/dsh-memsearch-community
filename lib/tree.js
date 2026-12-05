/**
 * The human-facing conversation archive.
 *
 * Layout: `<root>/<YYYY.MM.DD>/<session title>/<session title>.txt`
 *
 * One folder per day, one folder per session inside it, and one or more text
 * files inside that. When a file reaches `maxBytes` the next turn opens a
 * numbered continuation, `<title>（2）.txt`, then `（3）`, and so on. Readers walk
 * the day folder, then the title folder, then every `.txt` in it.
 *
 * Two sessions may share a title on the same day; the second one gets
 * `<title>（2）` as its folder so renaming one never moves the other's transcript.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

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
   * Pick the folder a session owns inside a day.
   *
   * Folders are named after the session title, but two sessions can share a
   * title: the second one gets `标题（2）`. `selfFolder` is the caller's current
   * folder and counts as free because the caller is moving away from it.
   */
  #claimFolder(day, base, sessionId, selfFolder) {
    const owner = new Map();
    for (const [id, record] of Object.entries(this.state.sessions)) {
      if (!record) continue;
      // Older state records only carry `path`; their folder is its parent.
      const folder = record.folder || (record.path ? record.path.slice(0, Math.max(record.path.lastIndexOf("\\"), record.path.lastIndexOf("/"))) : null);
      if (folder) owner.set(folder, id);
    }
    const dayDir = this.dayDir(day);
    for (let n = 1; n < 1000; n++) {
      const candidate = join(dayDir, n === 1 ? base : `${base}（${n}）`);
      if (candidate === selfFolder) return candidate;
      if (!existsSync(candidate)) return candidate;
      const holder = owner.get(candidate);
      if (holder === undefined || holder === sessionId) return candidate;
    }
    return join(dayDir, `${base}（${Date.now()}）`);
  }

  /**
   * Pick the volume a new block belongs in: keep filling the session's current
   * file while it stays under the limit, otherwise open the next volume.
   */
  #targetVolume(folder, base, currentPath, blockBytes) {
    const files = readdirSync(folder)
      .filter((f) => volumeIndexOf(f, base) > 0)
      .sort((a, b) => volumeIndexOf(a, base) - volumeIndexOf(b, base))
      .map((f) => join(folder, f));

    if (currentPath && existsSync(currentPath) && this.#sizeOf(currentPath) + blockBytes <= this.maxBytes) {
      return currentPath;
    }
    if (files.length === 0) return join(folder, volumeName(base, 1));
    const last = files[files.length - 1];
    if (this.#sizeOf(last) + blockBytes <= this.maxBytes) return last;
    const nextIndex = volumeIndexOf(basename(last), base) + 1;
    return join(folder, volumeName(base, nextIndex));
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
    let folder;
    let currentPath;

    if (record && record.day === day && record.folder && existsSync(record.folder)) {
      folder = record.folder;
      currentPath = record.path;
      if (record.title !== base) {
        folder = this.#renameFolder(sessionId, record, day, base);
        currentPath = this.state.sessions[sessionId].path;
      }
    } else {
      folder = this.#claimFolder(day, base, sessionId);
      mkdirSync(folder, { recursive: true });
      currentPath = null;
    }

    const fileBase = basename(folder);
    const target = this.#targetVolume(folder, fileBase, currentPath, Buffer.byteLength(block, "utf8"));
    appendFileSync(target, block, "utf8");
    this.state.sessions[sessionId] = { path: target, day, title: fileBase, folder };
    this.save();
    return target;
  }

  /** Move a session's folder and volumes after a title change. */
  renameForTitle(sessionId, title) {
    const record = this.state.sessions[sessionId];
    if (!record || !record.folder || !existsSync(record.folder)) return null;
    const nextBase = safeFileBase(title, record.title || basename(record.folder));
    if (nextBase === record.title) return record.path;
    return this.#renameFolder(sessionId, record, record.day, nextBase);
  }

  #renameFolder(sessionId, record, day, nextBase) {
    const previousFolder = record.folder;
    const previousBase = basename(previousFolder);
    const targetFolder = this.#claimFolder(day, nextBase, sessionId, previousFolder);
    const targetBase = basename(targetFolder);

    if (targetFolder !== previousFolder) {
      try {
        if (existsSync(targetFolder)) {
          mkdirSync(targetFolder, { recursive: true });
        }
        renameSync(previousFolder, targetFolder);
      } catch {
        return previousFolder; // keep the old folder rather than lose the data
      }
    }

    // Rename the volumes to the new base name, keeping their numbers.
    try {
      for (const file of readdirSync(targetFolder)) {
        const index = volumeIndexOf(file, previousBase);
        if (index === 0) continue;
        const next = volumeName(targetBase, index);
        if (next === file) continue;
        const target = join(targetFolder, next);
        if (existsSync(target)) continue;
        renameSync(join(targetFolder, file), target);
      }
    } catch {
      /* leave whatever was renamed renamed */
    }

    const files = readdirSync(targetFolder)
      .filter((f) => volumeIndexOf(f, targetBase) > 0)
      .sort((a, b) => volumeIndexOf(a, targetBase) - volumeIndexOf(b, targetBase));

    const path = files.length ? join(targetFolder, files[0]) : join(targetFolder, volumeName(targetBase, 1));
    this.state.sessions[sessionId] = { ...record, path, title: targetBase, folder: targetFolder, day };
    this.save();
    return path;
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
