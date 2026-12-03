/**
 * dsh-memsearch — adapted build for DSH 0.2.2-rc.5
 *
 * 基于上游 dsh-memsearch 0.1.7 源码改造，改动点：
 *  1. peer 版本范围放宽到覆盖当前运行时（cordis / dsh-agent）；
 *  2. CLI 探测做缓存：memsearch 命令不存在时静默跳过索引 / 状态注入，
 *     不再让未接住的异常把 DSH 进程拖崩；
 *  3. pre-step 钩子整体包 try/catch，任何异常降级为放行原决策；
 *  4. 兼容 Windows：PATH 用 ; 分隔，CLI 解析同时覆盖 .cmd / .exe。
 *
 * 行为与上游一致：
 *  - 会话第一步注入一条状态消息（版本 / embedding / 日记目录 / 历史条数）；
 *  - 每轮结束把用户提问 + 最终回复追加到 <memoryDir>/<YYYY-MM-DD>.md；
 *  - 有 CLI 时后台增量建索引；无 CLI 时只写本地日记，检索暂不可用。
 */
import z from "@deepseek-ai/schemastery";
import "@deepseek-ai/cordis";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const name = "dsh-memsearch";
const inject = ["agents"];

const Config = z.object({
  enabled: z.boolean().default(true),
  /** Journal dir; empty = $MEMSEARCH_DIR/memory or ~/.memsearch/memory. */
  memoryDir: z.string().default(""),
  /** Milvus collection passed to the CLI; empty = configured default. */
  collection: z.string().default(""),
  /** Inject the session-start memsearch status + recall hint. */
  injectSessionStatus: z.boolean().default(true),
  /** Auto-append a journal entry after each turn. */
  capture: z.boolean().default(true),
  /** Ignore turns whose user prompt is shorter than this. */
  captureMinPromptLength: z.number().default(10),
  /** Cap on the raw exchange text written per turn. */
  maxCaptureChars: z.number().default(8000),
  /** Optional summarize plugin id; "" = raw fallback. */
  summarizePlugin: z.string().default(""),
  /** Re-run `memsearch index` after appending a journal entry. */
  indexAfterCapture: z.boolean().default(true),
});

const MS_TIMEOUT = 300000; // long: first onnx model download
const MS_STATUS_TIMEOUT = 15000;
const MAX_BUFFER = 8 * 1024 * 1024;

function home() {
  return os.homedir();
}

function expandPath(p) {
  return p.replace(/^~(?=$|\/)/, home());
}

function resolveMemoryDir(configured) {
  if (configured) return expandPath(configured);
  const base = process.env.MEMSEARCH_DIR;
  if (base) return path.join(expandPath(base), "memory");
  return path.join(home(), ".memsearch", "memory");
}

/** PATH separator: Windows ';', POSIX ':'. */
function pathSep() {
  return process.platform === "win32" ? ";" : ":";
}

function memsearchEnv() {
  const env = { ...process.env };
  // Windows 无开发者模式时 HF 缓存无法建软链，抑制该无害警告。
  env.HF_HUB_DISABLE_SYMLINKS_WARNING = "1";
  const existing = (env.PATH || "").split(pathSep()).filter(Boolean);
  const dirs = ["$HOME/.local/bin", "$HOME/.cargo/bin", "$HOME/bin", "/usr/local/bin", "/usr/bin", "/bin"]
    .map((d) => expandPath(d))
    .filter((d) => existsSync(d) && !existing.includes(d));
  // DSH bundled Python Scripts (Windows per-user install): memsearch.exe lives here.
  const runtimeScripts = [
    `${home()}/AppData/Local/Programs/DeepSeek Harness/resources/runtime/primary-runtime/dependencies/python/Scripts`,
  ]
    .map((d) => expandPath(d))
    .filter((d) => existsSync(d) && !existing.includes(d));
  env.PATH = [...runtimeScripts, ...dirs, ...existing].join(pathSep());
  return env;
}

/**
 * Resolve the memsearch executable once per process.
 * Returns null when the CLI is not installed; callers must treat null as "skip".
 */
let cliCache = undefined;
function resolveCli() {
  if (cliCache !== undefined) return cliCache;
  const env = memsearchEnv();
  const candidates = ["memsearch", "memsearch.exe", "memsearch.cmd", "memsearch.bat"];
  const pathDirs = (env.PATH || "").split(pathSep()).filter(Boolean);
  for (const dir of pathDirs) {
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

/** Run the memsearch CLI; never rejects. Returns { err, stdout, stderr, skipped }. */
function runMemsearch(args, { timeout = MS_TIMEOUT, input } = {}) {
  return new Promise((resolve) => {
    const cli = resolveCli();
    if (!cli) {
      resolve({ err: new Error("memsearch CLI not installed"), stdout: "", stderr: "", skipped: true });
      return;
    }
    execFile(cli, args, { env: memsearchEnv(), timeout, maxBuffer: MAX_BUFFER, ...(input !== undefined ? { input } : {}) }, (err, stdout, stderr) => {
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
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...(truncated)`;
}

function textOf(message) {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/** Unwrap an event's message payload. */
function messageOf(data) {
  if (data && typeof data === "object" && data.message && typeof data.message === "object") {
    return data.message;
  }
  return data;
}

/** Blocks the harness injects into the conversation; never a real user prompt. */
const INJECTED_TEXT = /^\s*(<system-reminder>|Time sampled while preparing)/;

/**
 * Committed events of a session.
 *
 * DSH exposes the log through `snapshotEvents()`; older builds also carried a
 * plain `events` array. Reading only `session.events` silently disabled capture
 * on current releases, because that property no longer exists.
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

/**
 * The last exchange of the session: the newest genuine user prompt plus the
 * final assistant reply that follows it.
 *
 * Injected context reaches the session as ordinary `user/message` events, so
 * `source.kind` decides what counts: only `kind: "user"` (and a message with no
 * source at all) is a real prompt. Everything else — `plugin`, `runtime-context`,
 * `time-context`, `skill-catalog`, `model-selection` — is skipped.
 */
function extractExchange(session) {
  let userText = "";
  let userSeq = -1;
  const events = sessionEvents(session);
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (!event || typeof event !== "object" || event.type !== "user/message") continue;
    const source = event.data && event.data.source;
    if (source && source.kind !== "user") continue; // injected context or our own status line
    const text = textOf(messageOf(event.data));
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
    const text = textOf(messageOf(event.data));
    if (!text) continue;
    assistantText = text;
    assistantSeq = event.seq;
    break;
  }
  return { userText, assistantText, assistantSeq };
}

async function buildStatusText(config, memoryDir) {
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
  let text = `[memsearch ${versionText}] embedding: ${providerText} | journal: ${memoryDir} | ${files.length} past memory file(s)`;
  if (files.length > 0) {
    text += ` (${files[0]} to ${files[files.length - 1]}). Use the memory-recall skill to search when the user's question could benefit from historical context.`;
  } else {
    text += ". No past memories yet; this session's exchanges will be saved automatically.";
  }
  if (!cliAvailable) {
    text += " (memsearch CLI 未安装：本轮只写日记，索引 / 语义检索暂不可用。)";
  }
  return text;
}

function createStatusMessage(text) {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "memory-recall", plugin: name, form: "snapshot", sections: [{ name, text }] },
  };
}

/**
 * Neutralise markdown headings inside captured text.
 *
 * The journal uses `### HH:MM` lines as its own separators, and `memsearch index`
 * splits markdown on headings. An assistant reply containing `### Something`
 * therefore produced phantom journal entries with a heading where the timestamp
 * belongs. Escaping the leading `#` keeps the text readable (`\### foo` renders
 * as `### foo`) while leaving the heading structure to the journal itself.
 */
function defuseHeadings(text) {
  return String(text).replace(/^(#{1,6})(\s)/gm, "\\$1$2");
}

async function captureTurn(config, memoryDir, session, state) {
  try {
    const { userText, assistantText, assistantSeq } = extractExchange(session);
    if (!userText || userText.length < config.captureMinPromptLength) return;
    if (assistantSeq === undefined) return;
    if (state.lastCaptured.get(session.id) === assistantSeq) return; // already captured
    state.lastCaptured.set(session.id, assistantSeq);

    const body = `[User]: ${truncate(userText, config.maxCaptureChars)}\n[DSH]: ${truncate(assistantText || "(no text)", config.maxCaptureChars)}`;
    let summary = `=== Final exchange, authoritative for outcome ===\n${defuseHeadings(body)}`;

    if (config.summarizePlugin && resolveCli()) {
      const res = await runMemsearch(["summarize", "--plugin", config.summarizePlugin, "--agent-name", "DSH"], { input: summary });
      if (!res.err && res.stdout.trim()) summary = defuseHeadings(res.stdout.trim());
    }

    mkdirSync(memoryDir, { recursive: true });
    const file = journalPath(memoryDir);
    appendFileSync(file, `\n### ${localDateParts().time}\n${summary}\n`, "utf8");

    if (config.indexAfterCapture && resolveCli()) {
      runMemsearch(["index", memoryDir, ...collectionArgs(config)]).then((res) => {
        if (res.err && !res.skipped) console.error(`[dsh-memsearch] index failed: ${(res.stderr || res.err.message).slice(0, 300)}`);
      });
    }
  } catch (err) {
    console.error(`[dsh-memsearch] captureTurn failed: ${err && err.message ? err.message : String(err)}`);
  }
}

function apply(ctx, config) {
  if (!config || !config.enabled) return;
  const memoryDir = resolveMemoryDir(config.memoryDir);
  const state = {
    statusInjected: new WeakSet(),
    sessionIndexed: new WeakSet(),
    lastCaptured: new Map(),
  };

  ctx.on("agent/pre-step", async ({ agent, messages, step, signal }, next) => {
    try {
      const decision = await next();
      if (!decision || decision.kind === "reject" || (signal && signal.aborted) || step !== 1) return decision;
      const session = agent && agent.session;
      if (!session) return decision;

      if (!state.sessionIndexed.has(session) && memoryFiles(memoryDir).length > 0 && resolveCli()) {
        state.sessionIndexed.add(session);
        runMemsearch(["index", memoryDir, ...collectionArgs(config)]).then((res) => {
          if (res.err && !res.skipped) console.error(`[dsh-memsearch] session index failed: ${(res.stderr || res.err.message).slice(0, 300)}`);
        });
      }

      if (config.injectSessionStatus && !state.statusInjected.has(session)) {
        state.statusInjected.add(session);
        const statusText = await buildStatusText(config, memoryDir);
        return { kind: "enter", messages: [createStatusMessage(statusText), ...(decision.messages || [])] };
      }
      return decision;
    } catch (err) {
      // 兜底：插件异常绝不拖垮主进程，放行原决策。
      console.error(`[dsh-memsearch] pre-step failed: ${err && err.message ? err.message : String(err)}`);
      try {
        return await next();
      } catch {
        return { kind: "enter", messages: [] };
      }
    }
  }, { prepend: true });

  if (config.capture) {
    ctx.on("session/event", (session, event) => {
      try {
        if (!event || event.type !== "turn/end" || !session) return;
        captureTurn(config, memoryDir, session, state);
      } catch (err) {
        console.error(`[dsh-memsearch] session/event failed: ${err && err.message ? err.message : String(err)}`);
      }
    });
  }
}

export { Config, apply, defuseHeadings, extractExchange, inject, name };
