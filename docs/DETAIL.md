# Memory search

Gives DeepSeek Harness a long-term memory that lives entirely on your machine.

## What it does

After every turn the plugin appends the user prompt and the final assistant
reply to a markdown journal under `~/.memsearch/memory/`, one file per day.
It then asks the `memsearch` CLI to index the journal into a local vector
store. On the next session start it prints a one-line status showing the CLI
version, the embedding provider, the journal path and how many past journal
files exist.

The journal is ordinary markdown: you can read it, diff it, back it up, or
delete it. The vector index is a local Milvus file at `~/.memsearch/milvus.db`.

## Requirements

The plugin works in two modes.

- **With the `memsearch` CLI installed** — journaling, indexing and semantic
  search all work. Install it with `pip install memsearch`.
- **Without the CLI** — journaling still works; indexing and recall are
  skipped and the status line says so. Nothing crashes.

## Using it

You do not have to do anything for memory to accumulate. To recall something,
ask the agent about an earlier session in plain language, for example
"what port did we use last time", and it can search the journal.

On the command line, the same store is available directly:

```
memsearch search "what did we decide about the proxy pool" -k 5
memsearch stats
memsearch index ~/.memsearch/memory
```

## What it does not do

It never injects memories into the conversation on its own. The first
assistant step sees a status line, not the memories themselves; retrieving
them is a deliberate search.

## Known limitations

- Only the final assistant reply is journaled. Intermediate steps and tool
  calls are dropped; `memsearch transcript` can recover them from session logs.
- Prompts shorter than 10 characters are not journaled.
- Indexing runs in the background, so a turn becomes searchable shortly after
  it ends rather than instantly.
- Search ranks by similarity, not by time, so ordinal questions such as "the
  first paper I sent you" are better answered from the journal file itself.
- Do not enable this alongside the upstream `dsh-memsearch` plugin: both would
  capture, and the journal would receive duplicate entries.

## Privacy

Everything stays local. Embeddings are computed by a local ONNX model; no
network calls are made by this plugin.
