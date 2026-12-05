/**
 * The human-facing conversation archive.
 *
 * Layout: `<root>/<YYYY.MM.DD>/<session title>/<file>.txt`
 *
 * A session that keeps going on later days continues numbering instead of
 * restarting:
 *
 *   day 1:  标题.txt
 *   day 2:  标题（2）.txt
 *   day 3:  标题（3）.txt
 *
 * Inside one day, a file that reaches `maxBytes` opens an overflow volume, which
 * is numbered from 1 within that day:
 *
 *   标题（1.1）.txt, 标题（1.2）.txt …   (day 1 overflow)
 *   标题（2.1）.txt, 标题（2.2）.txt …   (day 2 overflow)
 *
 * Every continuation file starts with a retrieval hint telling a reader to begin
 * at the session's first file and follow the date/volume order.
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

/**
 * File name for one day/volume slot of a session.
 *
 * Volume 0 is the day's first file: the bare title on day 1, `标题（2）` on day 2.
 * Overflow files of that day are numbered from 1: `标题（2.1）`, `标题（2.2）` …
 */
export function volumeName(base, dayIndex, volume = 0) {
  if (volume <= 0) return dayIndex <= 1 ? `${base}.txt` : `${base}（${dayIndex}）.txt`;
  return `${base}（${dayIndex}.${volume}）.txt`;
}

/** Parse `base.txt`, `base（n）.txt` or `base（n.m）.txt`. Returns null otherwise. */
export function parseVolume(fileName, base) {
  if (!fileName.endsWith(".txt")) return null;
  if (fileName === `${base}.txt`) return { day: 1, volume: 0 };
  const m = fileName.match(new RegExp(`^${escapeRegExp(base)}（(\\d+)(?:\\.(\\d+))?）\\.txt$`));
  if (!m) return null;
  return { day: Number(m[1]), volume: m[2] === undefined ? 0 : Number(m[2]) };
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Escape timestamp-looking lines inside captured text, so a quoted example such
 * as `[2026.12.04 09:00]` is not mistaken for a turn boundary.
 */
export function defuseStamps(text) {
  return String(text).replace(/^(\[\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}\])/gm, "\\$1");
}

/** Header written at the top of every continuation file. */
export function continuationHint(dayIndex, volume) {
  const slot = volume > 0 ? `第 ${dayIndex} 天第 ${volume} 卷` : `第 ${dayIndex} 天`;
  return [
    "【检索指引】",
    `本文件是该会话的延续内容（${slot}），不是开头。`,
    "检索、总结或补充本会话时，请先读同目录下的初始文件，再按日期与卷号顺序依次读取：",
    "初始文件 → （2） → （2.1） → （2.2） → （3） → …",
    "",
  ].join("\n");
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

  relocate(root) {
    const previous = this.state;
    this.root = root;
    this.statePath = join(root, ".dsh-memsearch-state.json");
    this.state = this.#load();
    if (previous && previous.flags) this.state.flags = { ...previous.flags, ...(this.state.flags || {}) };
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

  listDays() {
    try {
      return readdirSync(this.root)
        .filter((name) => /^\d{4}\.\d{2}\.\d{2}$/.test(name) && statSync(join(this.root, name)).isDirectory())
        .sort();
    } catch {
      return [];
    }
  }

  /** Session folders of one day. */
  sessionsOfDay(day) {
    try {
      return readdirSync(join(this.root, day))
        .filter((name) => statSync(join(this.root, day, name)).isDirectory())
        .sort();
    } catch {
      return [];
    }
  }

  /** Every text file of a session folder, ordered by day then volume. */
  volumes(day, base) {
    const dir = join(this.root, day, base);
    try {
      return readdirSync(dir)
        .map((name) => ({ name, slot: parseVolume(name, base) }))
        .filter((entry) => entry.slot)
        .sort((a, b) => a.slot.day - b.slot.day || a.slot.volume - b.slot.volume)
        .map((entry) => join(dir, entry.name));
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

  /** Folders are claimed per session so a rename never moves another transcript. */
  #claimFolder(day, base, sessionId, selfFolder) {
    const owner = new Map();
    for (const [id, record] of Object.entries(this.state.sessions)) {
      if (!record) continue;
      if (record.folder) owner.set(record.folder, id);
      for (const folder of Object.values(record.folders || {})) {
        if (folder) owner.set(folder, id);
      }
      if (!record.folder && record.path) {
        const parent = record.path.slice(0, Math.max(record.path.lastIndexOf("\\"), record.path.lastIndexOf("/")));
        if (parent) owner.set(parent, id);
      }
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

  /** Which day of this session `day` is (1-based), registering new days in order. */
  #dayIndexOf(record, day) {
    const days = Array.isArray(record && record.days) ? [...record.days] : [];
    if (!days.includes(day)) days.push(day);
    return { days, index: days.indexOf(day) + 1 };
  }

  /** Highest volume already used for `dayIndex` in this folder (-1 when none). */
  #maxVolume(folder, base, dayIndex) {
    let max = -1;
    try {
      for (const name of readdirSync(folder)) {
        const slot = parseVolume(name, base);
        if (slot && slot.day === dayIndex) max = Math.max(max, slot.volume);
      }
    } catch {
      /* empty folder */
    }
    return max;
  }

  /**
   * Append one exchange and return the file it went into.
   */
  appendTurn({ sessionId, title, date = new Date(), userText, assistantText }) {
    this.ensureRoot();
    const day = dayName(date);
    const wanted = safeFileBase(title, `会话-${String(sessionId).slice(-6)}`);

    const block = [
      `[${dayStamp(date)}]`,
      `[User]: ${defuseStamps(userText)}`,
      `[DSH]: ${defuseStamps(assistantText || "(无回答)")}`,
      "",
    ].join("\n");

    let record = this.state.sessions[sessionId];
    let folder;
    let currentPath = null;

    const sameDayFolder = record && record.day === day && record.folder && existsSync(record.folder);

    if (sameDayFolder && record.title === wanted) {
      folder = record.folder;
      currentPath = record.path;
    } else if (sameDayFolder) {
      folder = this.#renameAllDays(sessionId, record, wanted);
      record = this.state.sessions[sessionId];
      folder = record.folder;
      currentPath = record.path;
    } else {
      // New session, or the same session on another day: one folder per day.
      folder = this.#claimFolder(day, wanted, sessionId);
      mkdirSync(folder, { recursive: true });
    }

    const base = basename(folder);
    const { days, index: dayIndex } = this.#dayIndexOf(record, day);
    const folders = { ...(record && record.folders ? record.folders : {}), [day]: folder };

    // Continue the current file while it has room.
    if (currentPath && existsSync(currentPath)) {
      const slot = parseVolume(basename(currentPath), base);
      const room = this.#sizeOf(currentPath) + Buffer.byteLength(block, "utf8") <= this.maxBytes;
      if (slot && slot.day === dayIndex && room) {
        appendFileSync(currentPath, block, "utf8");
        this.state.sessions[sessionId] = { ...record, path: currentPath, day, title: base, folder, days, folders };
        this.save();
        return currentPath;
      }
    }

    // Otherwise open the next volume of this day.
    const nextVolume = this.#maxVolume(folder, base, dayIndex) + 1;
    const target = join(folder, volumeName(base, dayIndex, nextVolume));
    if (!(dayIndex === 1 && nextVolume === 0)) {
      appendFileSync(target, continuationHint(dayIndex, nextVolume), "utf8");
    }
    appendFileSync(target, block, "utf8");
    this.state.sessions[sessionId] = { ...record, path: target, day, title: base, folder, days, folders };
    this.save();
    return target;
  }

  /** Public rename entry used by the session/title event. */
  renameForTitle(sessionId, title) {
    const record = this.state.sessions[sessionId];
    if (!record || !record.folder || !existsSync(record.folder)) return null;
    const next = safeFileBase(title, record.title || basename(record.folder));
    if (next === record.title) return record.path;
    this.#renameAllDays(sessionId, record, next);
    return this.state.sessions[sessionId].path;
  }

  /**
   * Rename every day folder a session owns, keeping each file's day/volume slot.
   *
   * A session may already have per-day folder names that differ (one day the
   * folder was disambiguated as `周报（2）`), so the recorded folder map is the
   * source of truth rather than a single derived name.
   */
  #renameAllDays(sessionId, record, nextBase) {
    const days = Array.isArray(record.days) && record.days.length ? record.days : [record.day];
    const folders = { ...(record.folders || {}) };
    let currentFolder = record.folder;
    let currentPath = record.path;

    for (const day of days) {
      const fromDir = folders[day] || join(this.root, day, record.title || nextBase);
      if (!existsSync(fromDir)) continue;
      const previousBase = basename(fromDir);
      const toDir = this.#claimFolder(day, nextBase, sessionId, fromDir);
      const nextFolderBase = basename(toDir);

      if (toDir !== fromDir) {
        // Never rename onto an existing folder: Windows would replace it.
        if (existsSync(toDir)) continue;
        try {
          renameSync(fromDir, toDir);
        } catch {
          continue;
        }
      }

      try {
        for (const name of readdirSync(toDir)) {
          const slot = parseVolume(name, previousBase);
          if (!slot) continue;
          const next = volumeName(nextFolderBase, slot.day, slot.volume);
          if (next === name) continue;
          const target = join(toDir, next);
          if (existsSync(target)) continue;
          renameSync(join(toDir, name), target);
        }
      } catch {
        /* best effort */
      }

      folders[day] = toDir;
      if (day === record.day) {
        currentFolder = toDir;
        const files = this.volumes(day, nextFolderBase);
        currentPath = files.length ? files[0] : join(toDir, volumeName(nextFolderBase, 1, 0));
      }
    }

    this.state.sessions[sessionId] = { ...record, title: nextBase, folder: currentFolder, path: currentPath, folders };
    this.save();
    return currentPath;
  }

  /**
   * Bring archives written before 0.5.0 up to the day-numbering scheme.
   *
   * Sessions recorded by older versions have no `days` map, so the day folders
   * are discovered by title: every day that holds a folder with that name is one
   * day of the session, in date order. Files already named for a later day are
   * left alone, and nothing is overwritten.
   */
  migrateDayNaming() {
    if (this.countsAsFlag("dayNamingMigrated")) return 0;
    const days = this.listDays();
    let changed = 0;

    for (const [sessionId, record] of Object.entries(this.state.sessions)) {
      const base = record.title || (record.folder ? basename(record.folder) : null);
      if (!base) continue;
      const present = days.filter((day) => existsSync(join(this.root, day, base)));
      if (!present.length) continue;

      present.forEach((day, index) => {
        const dayIndex = index + 1;
        const dir = join(this.root, day, base);
        let names;
        try {
          names = readdirSync(dir);
        } catch {
          return;
        }
        for (const name of names) {
          const slot = parseVolume(name, base);
          if (!slot) continue;
          const target = join(dir, volumeName(base, dayIndex, slot.volume));
          if (target === join(dir, name)) {
            // already correct; only make sure a continuation carries its hint
            if (dayIndex > 1 || slot.volume > 0) this.#ensureHint(target, dayIndex, slot.volume);
            continue;
          }
          if (existsSync(target)) continue;
          try {
            renameSync(join(dir, name), target);
            changed++;
            if (dayIndex > 1 || slot.volume > 0) this.#ensureHint(target, dayIndex, slot.volume);
          } catch {
            /* leave it in place */
          }
        }
      });

      const folders = {};
      for (const day of present) folders[day] = join(this.root, day, base);
      const lastDay = present[present.length - 1];
      const volumes = this.volumes(lastDay, base);
      this.state.sessions[sessionId] = {
        ...record,
        title: base,
        day: lastDay,
        days: present,
        folder: folders[lastDay],
        path: volumes.length ? volumes[volumes.length - 1] : join(folders[lastDay], volumeName(base, present.length, 0)),
        folders,
      };
    }

    this.setFlag("dayNamingMigrated", true);
    this.save();
    return changed;
  }

  #ensureHint(file, dayIndex, volume) {
    try {
      const text = readFileSync(file, "utf8");
      if (text.startsWith("【检索指引】")) return;
      writeFileSync(file, continuationHint(dayIndex, volume) + text, "utf8");
    } catch {
      /* best effort */
    }
  }

  /** Move files written by the flat layout into the folder layout. */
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

