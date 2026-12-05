/**
 * dsh-memsearch-community — automatic local memory for DeepSeek Harness.
 *
 * Two stores are written on every captured turn:
 *   1. `<dataRoot>/<YYYY.MM.DD>/<session title>.txt` — human-facing archive
 *   2. `~/.memsearch/memory/YYYY-MM-DD.md`          — indexed by the memsearch CLI
 *
 * First activation offers a short setup: where the archive lives, whether to
 * install the optional search CLI, and whether to import conversations from
 * before the plugin existed. Those prompts are native desktop dialogs; when no
 * prompt can be shown the plugin falls back to its configuration.
 */
import z from "@deepseek-ai/schemastery";
import "@deepseek-ai/cordis";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { askYesNo, defaultDataRoot, openFolder, pickFolder } from "./dialogs.js";
import { Archive, dayName, dayStamp } from "./tree.js";
import { importHistory } from "./import.js";

const name = "dsh-memsearch-community";
const inject = ["agents"];

const Config = z.object({
  enabled: z.boolean().default(true),
  /** Archive root. Empty = ask once, then `~/Documents/DSH对话数据`. */
  dataRoot: z.string().default(""),
  /** Journal dir for the search index; empty = ~/.memsearch/memory. */
  memoryDir: z.string().default(""),
  collection: z.string().default(""),
  injectSessionStatus: z.boolean().default(true),
  capture: z.boolean().default(true),
  /** Skip turns whose user prompt is shorter than this. */
  captureMinPromptLength: z.number().default(10),
  maxCaptureChars: z.number().default(8000),
  summarizePlugin: z.string().default(""),
  indexAfterCapture: z.boolean().default(true),
  /** Ask for the archive folder on first run. */
  askDataRoot: z.boolean().default(true),
  /** Offer to install the memsearch CLI when it is missing. */
  offerCliInstall: z.boolean().default(true),
  /** Install the CLI without asking (pip install memsearch). */
  autoInstallCli: z.boolean().default(false),
  /** Offer to import conversations from before installation. */
  importHistory: z.union([z.const("ask"), z.const("yes"), z.const("no")]).default("ask"),
  /** Day folders kept before the cleanup prompt appears. */
  retentionDays: z.number().default(60),
  /** Size cap of one archive text file; a new volume starts when it is reached. */
  maxFileSizeKB: z.number().default(512),
});

const MS_TIMEOUT = 300000;
const MS_STATUS_TIMEOUT = 15000;
const MAX_BUFFER = 8 * 1024 * 1024;

function home() {
  // Some launchers hand the process a mojibake USERPROFILE (CP936 bytes decoded
  // as UTF-8), which produces paths like `C:\Users\??\...` that do not exist.
  // Prefer the first candidate that is a real directory.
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

function expandPath(p) {
  return String(p || "").replace(/^~(?=$|\/)/, home());
}

function resolveMemoryDir(configured) {
  if (configured) return expandPath(configured);
  const base = process.env.MEMSEARCH_DIR;
  if (base) return path.join(expandPath(base), "memory");
  return path.join(home(), ".memsearch", "memory");
}

function pathSep() {
  return process.platform === "win32" ? ";" : ":";
}

function memsearchEnv() {
  const env = { ...process.env };
  const existing = (env.PATH || "").split(pathSep()).filter(Boolean);
  const dirs = ["$HOME/.local/bin", "$HOME/.cargo/bin", "$HOME/bin", "/usr/local/bin", "/usr/bin", "/bin"]
    .map((d) => expandPath(d))
    .filter((d) => existsSync(d) && !existing.includes(d));
  env.PATH = [...dirs, ...existing].join(pathSep());
  return env;
}

/**
 * Directories worth scanning for the CLI, beyond the inherited PATH.
 *
 * DSH's own bundled Python installs console scripts into a directory that is not
 * always on the process PATH, and `pip install --user` lands in a per-user
 * Scripts folder. Scanning these explicitly keeps detection working whichever
 * way the CLI was installed.
 */
function cliDirs() {
  const dirs = [];
  const push = (dir) => {
    if (!dir) return;
    try {
      if (existsSync(dir)) dirs.push(dir);
    } catch {
      /* ignore */
    }
  };

  for (const dir of (memsearchEnv().PATH || "").split(pathSep())) push(dir);

  const appData = process.env.APPDATA;
  const localAppData = process.env.LOCALAPPDATA;
  const base = home();
  push(path.join(base, ".local", "bin"));
  push(path.join(base, ".cargo", "bin"));
  push(path.join(localAppData || "", "Programs", "Python", "Launcher"));

  // %APPDATA%\Python\Python3xx\Scripts
  for (const root of [appData, localAppData].filter(Boolean)) {
    const pythonRoot = path.join(root, "Python");
    try {
      for (const entry of readdirSync(pythonRoot)) {
        if (/^Python3/i.test(entry)) push(path.join(pythonRoot, entry, "Scripts"));
      }
    } catch {
      /* no python root */
    }
    const programs = path.join(root, "Programs", "Python");
    try {
      for (const entry of readdirSync(programs)) push(path.join(programs, entry, "Scripts"));
    } catch {
      /* not installed there */
    }
  }

  // DSH's bundled runtime
  const harness = path.join(localAppData || "", "Programs", "DeepSeek Harness", "resources", "runtime");
  for (const sub of ["primary-runtime", "cli"]) {
    push(path.join(harness, sub, "dependencies", "python", "Scripts"));
  }

  return [...new Set(dirs)];
}

let cliCache;
let cliCheckedAt = 0;

function resolveCli(force = false) {
  // A missing CLI is re-checked at most once a minute: installing it outside the
  // plugin must not require restarting the whole Harness.
  if (!force && cliCache !== undefined) {
    if (cliCache) return cliCache;
    if (Date.now() - cliCheckedAt < 60000) return null;
  }
  cliCheckedAt = Date.now();
  const candidates = ["memsearch", "memsearch.exe", "memsearch.cmd", "memsearch.bat"];
  for (const dir of cliDirs()) {
    for (const cand of candidates) {
      const full = path.join(dir, cand);
      if (existsSync(full)) {
        cliCache = full;
        return cliCache;
      }
    }
  }
  cliCache = null;
  return cliCache;
}

function runMemsearch(args, { timeout = MS_TIMEOUT, input } = {}) {
  return new Promise((resolve) => {
    const cli = resolveCli();
    if (!cli) {
      resolve({ err: new Error("memsearch CLI not installed"), stdout: "", stderr: "", skipped: true });
      return;
    }
    execFile(cli, args, { env: memsearchEnv(), timeout, maxBuffer: MAX_BUFFER, windowsHide: true, ...(input !== undefined ? { input } : {}) }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || "", stderr: stderr || "", skipped: false });
    });
  });
}

function localDateParts(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
  };
}

function journalPath(memoryDir, now = new Date()) {
  return path.join(memoryDir, `${localDateParts(now).date}.md`);
}

function memoryFiles(memoryDir) {
  try {
    return readdirSync(memoryDir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return [];
  }
}

function collectionArgs(config) {
  return config.collection ? ["--collection", config.collection] : [];
}

function truncate(text, max) {
  const value = String(text || "");
  return value.length <= max ? value : `${value.slice(0, max)}...(truncated)`;
}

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

const INJECTED_TEXT = /^\s*(<system-reminder>|Time sampled while preparing)/;

/**
 * Committed events of a session.
 *
 * DSH exposes the log through `snapshotEvents()`; older builds carried a plain
 * `events` array. Reading only `session.events` silently disabled capture on
 * current releases, because that property no longer exists.
 */
function sessionEvents(session) {
  if (!session) return [];
  if (typeof session.snapshotEvents === "function") {
    const events = session.snapshotEvents();
    return Array.isArray(events) ? events : [];
  }
  if (typeof session.ownEvents === "function") {
    const events = session.ownEvents();
    return Array.isArray(events) ? events : [];
  }
  return Array.isArray(session.events) ? session.events : [];
}

/** Latest title recorded for a session, if any. */
function sessionTitle(session) {
  const events = sessionEvents(session);
  let title = "";
  for (const event of events) {
    if (event && event.type === "session/title" && event.data && typeof event.data.title === "string") title = event.data.title;
  }
  return title;
}

/**
 * The last exchange of the session: the newest genuine user prompt plus the
 * final assistant reply that follows it.
 */
function extractExchange(session) {
  let userText = "";
  let userSeq = -1;
  const events = sessionEvents(session);
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (!event || typeof event !== "object" || event.type !== "user/message") continue;
    const source = event.data && event.data.source;
    if (source && source.kind !== "user") continue;
    const text = textOf(payloadOf(event.data));
    if (!text || INJECTED_TEXT.test(text)) continue;
    userText = text;
    userSeq = typeof event.seq === "number" ? event.seq : i;
  }
  if (!userText) return { userText: "", assistantText: "", assistantSeq: undefined };

  let assistantText = "";
  let assistantSeq;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (!event || typeof event !== "object" || event.type !== "assistant/message") continue;
    if (typeof event.seq === "number" && typeof userSeq === "number" && event.seq < userSeq) continue;
    const text = textOf(payloadOf(event.data));
    if (!text) continue;
    assistantText = text;
    assistantSeq = event.seq;
    break;
  }
  return { userText, assistantText, assistantSeq, userSeq };
}

/** Escape markdown headings so a reply cannot split the journal structure. */
function defuseHeadings(text) {
  return String(text).replace(/^(#{1,6})(\s)/gm, "\\$1$2");
}

function createStatusMessage(text) {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "memory-recall", plugin: name, form: "snapshot", sections: [{ name, text }] },
  };
}

async function buildStatusText(config, memoryDir, archive) {
  const cliAvailable = Boolean(resolveCli());
  let versionText = "n/a";
  let providerText = "(no CLI)";
  if (cliAvailable) {
    const version = await runMemsearch(["--version"], { timeout: MS_STATUS_TIMEOUT });
    const provider = await runMemsearch(["config", "get", "embedding.provider"], { timeout: MS_STATUS_TIMEOUT });
    versionText = (version.stdout || version.stderr || "?").replace(/^memsearch,\s*/i, "").replace(/,\s*$/, "").trim();
    providerText = provider.stdout.trim() || "(default)";
  }
  const files = memoryFiles(memoryDir);
  const days = archive ? archive.listDays().length : 0;
  let text = `[memsearch ${versionText}] embedding: ${providerText} | journal: ${memoryDir} | ${files.length} past memory file(s)`;
  text += ` | archive: ${archive ? archive.root : "(off)"} (${days} day folder(s))`;
  if (files.length > 0) text += ". Use the memory-recall skill to search when the user's question could benefit from historical context.";
  else text += ". No past memories yet; this session's exchanges will be saved automatically.";
  if (!cliAvailable) text += " (memsearch CLI 未安装：只写日记与归档，索引 / 语义检索暂不可用。)";
  return text;
}

function installCli() {
  return new Promise((resolve) => {
    const candidates = process.platform === "win32"
      ? [["python", ["-m", "pip", "install", "--user", "memsearch"]], ["py", ["-3", "-m", "pip", "install", "--user", "memsearch"]]]
      : [["python3", ["-m", "pip", "install", "--user", "memsearch"]], ["pip", ["install", "--user", "memsearch"]]];
    const tryNext = (index) => {
      if (index >= candidates.length) return resolve({ ok: false, reason: "no python found" });
      const [cmd, args] = candidates[index];
      execFile(cmd, args, { timeout: 600000, maxBuffer: MAX_BUFFER, windowsHide: true }, (err) => {
        if (err) return tryNext(index + 1);
        cliCache = undefined;
        resolve({ ok: true, cli: resolveCli() });
      });
    };
    tryNext(0);
  });
}

/** One-time setup: archive location, CLI install offer, history import offer. */
async function runSetup(config, archive, log) {
  if (archive.countsAsFlag("setupDone")) return;

  if (config.askDataRoot && !config.dataRoot && !archive.countsAsFlag("dataRootAsked")) {
    const picked = await pickFolder({ title: "选择 DSH 对话数据的保存位置", initial: path.dirname(archive.root) });
    archive.setFlag("dataRootAsked");
    if (picked.ok && picked.path) {
      archive.relocate(picked.path);
      archive.setFlag("dataRoot", picked.path);
    }
  }

  if (!archive.countsAsFlag("cliOffered") && !resolveCli()) {
    // Never block the session on a package install: kick it off and report later.
    const startInstall = () => {
      installCli().then((res) => {
        log(res.ok ? `[memsearch] CLI 已安装: ${res.cli}` : `[memsearch] CLI 安装失败: ${res.reason}`);
      });
    };
    if (config.autoInstallCli) {
      startInstall();
    } else if (config.offerCliInstall) {
      const answer = await askYesNo({
        title: "是否安装检索命令行工具？",
        message: "memsearch CLI 负责把记录变成可语义检索的索引。\n不装也能用：对话仍会按日期归档成 txt。\n装好后可以用「上次我们聊的…」这类提问翻旧账。\n\n现在安装吗？（约需 Python 3.10+，后台进行）",
      });
      if (answer.ok && answer.answer) {
        startInstall();
      } else {
        log("[memsearch] 用户暂不安装 CLI");
        archive.setFlag("cliDeclined", true);
      }
      archive.setFlag("cliOffered");
    }
  }

  if (!archive.countsAsFlag("historyAsked") && config.importHistory === "ask") {
    const answer = await askYesNo({
      title: "导入安装前的历史对话？",
      message: "插件只自动记录安装之后发生的对话。\n是否把本机已有的 DSH 历史会话也导出成 txt，按日期归档？\n（只在本机处理，不会上传）",
    });
    archive.setFlag("historyAsked");
    if (answer.ok && answer.answer) {
      const summary = importHistory(archive, {
        minPromptLength: config.captureMinPromptLength,
        maxCaptureChars: config.maxCaptureChars,
      });
      log(`[memsearch] 历史导入完成: ${JSON.stringify(summary)}`);
    }
  } else if (!archive.countsAsFlag("historyAsked") && config.importHistory === "yes") {
    archive.setFlag("historyAsked");
    const summary = importHistory(archive, {
      minPromptLength: config.captureMinPromptLength,
      maxCaptureChars: config.maxCaptureChars,
    });
    log(`[memsearch] 历史导入完成: ${JSON.stringify(summary)}`);
  }

  archive.setFlag("setupDone");
}

/** Prompt once when the archive holds more day folders than the retention limit. */
async function checkRetention(config, archive, log) {
  const days = archive.listDays();
  if (days.length <= config.retentionDays) {
    if (archive.countsAsFlag("retentionWarned")) archive.setFlag("retentionWarned", false);
    return;
  }
  if (archive.countsAsFlag("retentionWarned")) return;
  archive.setFlag("retentionWarned");
  const answer = await askYesNo({
    title: "对话数据已达上限",
    message: `已经积累了 ${days.length} 天的对话数据（上限 ${config.retentionDays} 天）。\n是否现在打开文件夹，清理不需要的记录？`,
  });
  if (answer.ok && answer.answer) {
    const res = await openFolder(archive.root);
    // explorer.exe returns a non-zero status even when it opens the folder.
    const failed = res && res.err && process.platform !== "win32";
    log(`[memsearch] 已打开归档目录: ${archive.root}${failed ? " (打开失败)" : ""}`);
  }
}

function archiveFor(config) {
  const root = config.dataRoot ? expandPath(config.dataRoot) : defaultDataRoot();
  const maxBytes = Math.max(64, Number(config.maxFileSizeKB) || 512) * 1024;
  const archive = new Archive(root, { maxBytes });
  // A folder picked in a previous run wins over the computed default, which can
  // be wrong when the launcher hands the process a mojibake home directory.
  const saved = archive.state && archive.state.flags && archive.state.flags.dataRoot;
  if (!config.dataRoot && saved && saved !== root) {
    archive.relocate(saved);
    archive.maxBytes = maxBytes;
  }
  if (config.dataRoot && !archive.state.flags.dataRootAsked) {
    archive.setFlag("dataRootAsked");
  }
  return archive;
}

function apply(ctx, config) {
  if (!config || !config.enabled) return;
  const memoryDir = resolveMemoryDir(config.memoryDir);
  const archive = archiveFor(config);
  const state = {
    statusInjected: new WeakSet(),
    sessionIndexed: new WeakSet(),
    setup: false,
    lastCaptured: new Map(),
  };
  const log = (message) => console.error(message);

  // Upgrading from the flat layout (`<day>/<title>.txt`) moves those files into
  // their session folder once; later starts are no-ops. The second call renumbers
  // archives written before the day/volume scheme existed.
  try {
    const moved = archive.migrateLayout();
    if (moved) log(`[memsearch] 归档结构迁移: ${moved} 个文件移入会话文件夹`);
    const renumbered = archive.migrateDayNaming();
    if (renumbered) log(`[memsearch] 归档编号迁移: ${renumbered} 个文件按天数重新编号`);
  } catch (err) {
    log(`[memsearch] 归档迁移失败: ${err && err.message ? err.message : String(err)}`);
  }

  ctx.on("agent/pre-step", async ({ agent, messages, step, signal }, next) => {
    try {
      const decision = await next();
      if (!decision || decision.kind === "reject" || (signal && signal.aborted) || step !== 1) return decision;
      const session = agent && agent.session;
      if (!session) return decision;

      if (!state.setup) {
        state.setup = true;
        await runSetup(config, archive, log);
      }

      if (!state.sessionIndexed.has(session) && memoryFiles(memoryDir).length > 0 && resolveCli()) {
        state.sessionIndexed.add(session);
        runMemsearch(["index", memoryDir, ...collectionArgs(config)]).then((res) => {
          if (res.err && !res.skipped) log(`[memsearch] session index failed: ${(res.stderr || res.err.message).slice(0, 300)}`);
        });
      }

      if (config.injectSessionStatus && !state.statusInjected.has(session)) {
        state.statusInjected.add(session);
        const statusText = await buildStatusText(config, memoryDir, archive);
        return { kind: "enter", messages: [createStatusMessage(statusText), ...(decision.messages || [])] };
      }
      return decision;
    } catch (err) {
      log(`[memsearch] pre-step failed: ${err && err.message ? err.message : String(err)}`);
      try {
        return await next();
      } catch {
        return { kind: "enter", messages: [] };
      }
    }
  }, { prepend: true });

  if (!config.capture) return;

  ctx.on("session/event", (session, event) => {
    try {
      if (!event || !session) return;

      if (event.type === "session/title" && event.data && typeof event.data.title === "string") {
        const sessionId = session.id || (session.header && session.header.id);
        if (sessionId) archive.renameForTitle(String(sessionId), event.data.title);
        return;
      }

      if (event.type !== "turn/end") return;
      captureTurn().catch(() => {});
    } catch (err) {
      log(`[memsearch] session/event failed: ${err && err.message ? err.message : String(err)}`);
    }

    async function captureTurn() {
      const { userText, assistantText, assistantSeq, userSeq } = extractExchange(session);
      if (!userText || userText.length < config.captureMinPromptLength) return;
      if (assistantSeq === undefined) return;
      const sessionId = session.id || (session.header && session.header.id) || "session";
      // A continuation turn (goal round, steered re-run) ends without a new user
      // message; capturing it again would duplicate the same prompt.
      const last = state.lastCaptured.get(sessionId);
      if (last && (last.assistantSeq === assistantSeq || last.userSeq === userSeq)) return;
      state.lastCaptured.set(sessionId, { assistantSeq, userSeq });

      const title = sessionTitle(session);
      const now = new Date();

      // 1) human-facing archive
      try {
        archive.appendTurn({
          sessionId: String(sessionId),
          title,
          date: now,
          userText: truncate(userText, config.maxCaptureChars),
          assistantText: truncate(assistantText || "", config.maxCaptureChars),
        });
      } catch (err) {
        log(`[memsearch] archive write failed: ${err && err.message ? err.message : String(err)}`);
      }

      // 2) searchable markdown journal
      try {
        const body = `[User]: ${truncate(userText, config.maxCaptureChars)}\n[DSH]: ${truncate(assistantText || "(no text)", config.maxCaptureChars)}`;
        let summary = `=== Final exchange, authoritative for outcome ===\n${defuseHeadings(body)}`;
        if (config.summarizePlugin && resolveCli()) {
          const res = await runMemsearch(["summarize", "--plugin", config.summarizePlugin, "--agent-name", "DSH"], { input: summary });
          if (!res.err && res.stdout.trim()) summary = defuseHeadings(res.stdout.trim());
        }
        mkdirSync(memoryDir, { recursive: true });
        appendFileSync(journalPath(memoryDir, now), `\n### ${dayStamp(now).slice(-5)}\n${summary}\n`, "utf8");
        if (config.indexAfterCapture && resolveCli()) {
          runMemsearch(["index", memoryDir, ...collectionArgs(config)]).then((res) => {
            if (res.err && !res.skipped) log(`[memsearch] index failed: ${(res.stderr || res.err.message).slice(0, 300)}`);
          });
        }
      } catch (err) {
        log(`[memsearch] journal write failed: ${err && err.message ? err.message : String(err)}`);
      }

      // 3) retention prompt
      checkRetention(config, archive, log).catch(() => {});
    }
  });
}

export { Config, Archive, apply, defuseHeadings, extractExchange, importHistory, name, resolveCli, sessionEvents, sessionTitle };
