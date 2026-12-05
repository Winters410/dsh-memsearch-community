# dsh-memsearch-community

[![npm version](https://img.shields.io/npm/v/dsh-memsearch-community.svg)](https://www.npmjs.com/package/dsh-memsearch-community)
[![license](https://img.shields.io/npm/l/dsh-memsearch-community.svg)](LICENSE)

Automatic, local, cross-session memory for **DeepSeek Harness**.

Every finished turn is appended to a daily markdown journal, the journal is
indexed into a local vector store, and the agent can then recall earlier
sessions with semantic search. Nothing leaves the machine: embeddings are
computed locally with ONNX.

> This is an **unofficial community fork** of `dsh-memsearch` (upstream 0.1.7,
> MIT). It is not affiliated with the upstream author or with DeepSeek.

## Changes from upstream

**0.5.1 — existing archives are renumbered automatically**

Archives written before 0.5.0 named every day's file after the title, so a
session spanning three days had three identical names. On first start the plugin
now discovers the days of each recorded session, renames the files to the
day-numbered scheme (`标题`, `标题（2）`, `标题（3）`), and adds the retrieval hint
to the continuations. It runs once, never overwrites an existing file, and is a
no-op afterwards.

**0.5.0 — day numbering, overflow volumes and retrieval hints**

A session that spans several days keeps counting instead of restarting:

| File | Meaning |
| --- | --- |
| `标题.txt` | day 1 |
| `标题（2）.txt` | day 2 |
| `标题（3）.txt` | day 3 |

Inside one day, a file that reaches `maxFileSizeKB` opens an overflow volume
numbered from 1 within that day: `标题（1.1）.txt`, `标题（1.2）.txt` for day 1 and
`标题（2.1）.txt` for day 2.

Every continuation file now starts with a retrieval hint: read the session's
first file, then follow the date/volume order. Renaming a session renames its
folder on **every** day it spans, and a rename never lands on an occupied folder.

**0.4.1 — sessions never share a folder**

Two sessions with the same title used to share one folder, so renaming one moved
the other session's transcript into its own directory. A folder is now claimed per
session (`周报`, `周报（2）`), and the ownership map also understands state files
written by 0.4.0 that only recorded a file path.

Also fixes the volume helper reading the wrong directory when a session folder was
disambiguated.

**0.4.0 — one folder per session, numbered volumes**

The archive is now `root/<YYYY.MM.DD>/<session title>/<session title>.txt`. When a
file reaches `maxFileSizeKB` (default 512) the next turn continues in
`<session title>（2）.txt`, then `（3）`, and so on; readers walk the day folder,
the title folder, and every `.txt` in it. Renaming a session in DSH renames the
folder and all of its volumes. Archives written by earlier versions
(`<day>/<title>.txt`) are migrated into the new layout on first start.

A version badge was added to the top of this README.

**0.3.5 — one file per session, and renames never overwrite**

Two sessions can share a title on the same day. They used to append into a
single file, and a rename could even replace another session's file — on Windows
`rename` overwrites silently, which destroyed data. Names are now claimed per
session (`周报.txt`, `周报 (2).txt`), a rename picks a free name, and an existing
target aborts the rename instead of clobbering it.

**0.3.4 — escape timestamp-like lines in archived text**

A reply that quoted a line such as `[2026.12.04 09:00]` looked like a turn
boundary and split one exchange into several when the archive was parsed.
Captured text now escapes a leading timestamp.

**0.3.3 — no duplicate rows from continuation turns**

A continuation turn (goal round, steered re-run) ends without a new user
message, but the assistant reply has a fresh event sequence. The old guard only
compared that sequence, so every continuation journaled the *same* prompt again.
Capture now tracks the user-message sequence too and skips a turn whose prompt
has not changed.

Also: a missing CLI is re-checked once a minute instead of staying cached until
the process restarts, and opening the archive folder no longer reports a false
failure on Windows.

**0.3.2 — edge cases found in review**

- A state file that is valid JSON but lacks `flags`/`sessions` crashed plugin
  startup (`state.flags.dataRootAsked` on undefined). The state is normalised on
  load, so hand-edited or older files no longer break activation.
- Windows dialogs now run from a BOM-prefixed `.ps1` instead of `-Command`, so
  Chinese text reaches the native message box intact.
- Installing the CLI no longer blocks the first turn: `pip install` runs in the
  background and the result is logged.

**0.3.1 — robust home directory and CLI detection**

- Launchers can hand the process a mojibake `USERPROFILE`, which pointed the
  archive at a path like `C:\Users\??\Documents\...` that does not exist. The
  plugin now prefers the first home candidate that is a real directory, and a
  folder chosen in the picker is persisted and reused on the next start.
- CLI detection also scans known install locations (`pip install --user`
  Scripts, `%APPDATA%\Python\Python3xx\Scripts`, DSH's bundled runtime) instead
  of relying on the inherited `PATH`, which did not always contain them.

**0.3.0 — first-run setup, per-day archive, history import**

- **Setup prompts.** On first run the plugin asks three things with native
  desktop dialogs (WinForms / AppleScript / zenity): where the archive should
  live, whether to install the optional `memsearch` CLI, and whether to import
  conversations from before installation. Cancelled or unavailable dialogs fall
  back to the configuration fields in Settings → Plugins.
- **Per-day archive.** Every captured turn is also written to
  `<dataRoot>/<YYYY.MM.DD>/<session title>.txt`, one file per session, appended
  with a timestamp header. Renaming a session in DSH renames its file.
- **Retention prompt.** Once the archive holds more than `retentionDays`
  (default 60) day folders, the plugin asks once whether to open the folder for
  cleanup.
- **History import.** Reads `~/.dsh/sessions/**/session.v4.jsonl.zstd`,
  decompresses them, pairs each real prompt with its final answer, and writes
  them into the same day folders in chronological order.
- The searchable markdown journal in `~/.memsearch/memory` is still written, so
  semantic search keeps working exactly as before.

**0.2.3 — keep reply headings out of the journal structure**

The journal uses `### HH:MM` lines as separators and `memsearch index` splits
markdown on headings. An assistant reply containing `### Something` therefore
looked like a new journal entry with a heading where the timestamp belongs,
fragmenting one exchange into several phantom entries. Captured text now escapes
leading `#` characters (`\###` renders as `###`), so only the plugin's own
timestamp lines remain headings.

**0.2.2 — capture actually runs**

DSH's `Session` class exposes its log through `snapshotEvents()`, `ownEvents()`
and `eventAt()`; it has no `events` property. The upstream capture handler
guarded on `session.events`, so the guard was always false and **no turn was ever
journaled** on current DSH releases — journals only ever contained hand-written
test entries.

The plugin now reads the log through `snapshotEvents()` with fallbacks to
`ownEvents()` and the legacy `events` array, so capture works on both current
and older builds.

**0.2.1 — capture the real prompt**

DeepSeek Harness delivers injected context as ordinary `user/message` events:
`runtime-context`, `time-context`, `skill-catalog`, `model-selection` and the
plugin's own status line. Upstream skipped only `source.kind === "plugin"`, so
every journal entry began with harness boilerplate such as
`Time sampled while preparing turn 3, step 1: …` instead of what the user
actually asked.

The extractor now accepts only `source.kind === "user"` (plus messages that
carry no source at all), rejects text that still looks like an injected block,
and pairs the prompt with the final assistant reply that follows it.

**0.2.0 — installable bundle**

Packaged as a DSH bundle: `dsh.bundle.patch`, locale metadata, an icon, and a
detail document, so the plugin installs by package name instead of a hand-edited
profile patch. Also: Windows `PATH` handling, and graceful degradation when the
`memsearch` CLI is missing.

## What it does

| Behaviour | Detail |
| --- | --- |
| Journal capture | After each turn, appends the user prompt and the final assistant reply to `~/.memsearch/memory/YYYY-MM-DD.md` |
| Session archive | Also writes `<root>/<YYYY.MM.DD>/<session title>/<session title>.txt`, continuing in `（2）`, `（3）` volumes when a file reaches `maxFileSizeKB` |
| Auto indexing | Runs `memsearch index` in the background so the next turn can search the previous one |
| Session status | Injects one short status line at the start of a session (version, embedding provider, journal path, number of past journal files) |
| Graceful degradation | Without the `memsearch` CLI it still writes the journal, and skips indexing instead of failing |

Reading the archive walks `root → day folder → title folder → every .txt volume`.

It does **not** push memories into the model's context automatically. It gives
the agent a searchable store; the agent (or you) decides when to query it.

## Requirements

- DeepSeek Harness `0.2.x`
- Node.js >= 18 (provided by DSH)
- Optional but recommended: the [`memsearch`](https://pypi.org/project/memsearch/) CLI on `PATH` for indexing and search.
  Without it, journaling works and recall does not.

```bash
pip install memsearch     # or pipx install memsearch
memsearch --version
```

## Install

### From a published package

Ask the agent, or use **Plugins → Add plugin** and give the package name:

```
dsh-memsearch-community
```

The agent-side equivalent is `plugin_manager` with `action: install_bundle`
and the package name as `target`.

### From a local checkout

A local install links the directory instead of copying it, and a linked
directory does **not** get its dependencies installed. Install them once
inside the checkout first, otherwise activation fails with
`Cannot find package '@deepseek-ai/schemastery'`:

```bash
cd dsh-memsearch-community
npm install --omit=dev     # installs the plugin's deps and peer deps locally
```

Then install the directory:

```
plugin_manager → install_bundle → target: /absolute/path/to/dsh-memsearch-community
```

Then start a new session. The first message of the session shows the memory
status line when the plugin is live.

## Configuration

The bundle inserts one row, `memsearch-community`. Its configuration:

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch |
| `memoryDir` | `""` | Journal directory. Empty = `$MEMSEARCH_DIR/memory`, else `~/.memsearch/memory` |
| `collection` | `""` | Milvus collection name. Empty = the CLI's configured default |
| `injectSessionStatus` | `true` | Inject the status line at session start |
| `capture` | `true` | Append a journal entry after each turn |
| `captureMinPromptLength` | `10` | Skip turns whose user prompt is shorter than this |
| `maxCaptureChars` | `8000` | Per-field cap on the captured text |
| `summarizePlugin` | `""` | Optional CLI summarize plugin id |
| `indexAfterCapture` | `true` | Run `memsearch index` after each capture |

## Limitations

- Only the **final** assistant reply is stored; tool calls and intermediate
  steps are not. Use `memsearch transcript` for those.
- Prompts shorter than `captureMinPromptLength` are not journaled.
- Indexing is asynchronous, so a turn may be searchable a moment after it ends.
- Search returns similarity-ranked chunks, not chronological order. "What was
  the *first* document I sent?" needs the journal file or the session logs.
- If `dsh-memsearch` (upstream) is also enabled, both plugins capture and the
  journal receives duplicate entries. Enable only one.

## Licence

MIT. See [LICENSE](LICENSE). Portions derived from `dsh-memsearch` 0.1.7.
