# dsh-soul-memory

[简体中文](README.md) | English

> A layered memory plugin for DSH: keep what should always be remembered, what happened before, mistakes already made, and your coding rules in separate layers — injected on demand instead of dumped into the context window.

One plugin gives you: a resident core memory, searchable archived notes, a session knowledge graph, automatic mistake notes, project coding conventions, and the ability to recover old session details from billion-context summaries. Every layer has its own budget and its own switch, so they never crowd each other out.

- Requirements: Node.js ≥ 24, DSH ≥ 0.2.1-rc.2
- License: AGPL-3.0-or-later (closed-source commercial use requires a commercial license — see "Credits and license" below)
- Built on [dsh-soul](https://github.com/icyaaaww/dsh-soul) 2.0.1, with the core-memory layer ported from dsh-core-memory 1.0.1 (both MIT; notices retained in [NOTICE](NOTICE)).

---

## What it solves

| Problem | How this plugin solves it |
| --- | --- |
| A new session starts from scratch and forgets your preferences | Core memory `MEMORY.md` is injected into every session |
| You remember the conclusion but not the constraints or decisions behind it | The session graph records constraints, decisions and artifacts; `soul_recall` fetches them on demand |
| The same mistake is made over and over | After a tool error, the error and the fix that worked are recorded automatically and surfaced next session |
| Coding conventions have to be restated every time | Global `CODING.md` and project rule files such as `AGENTS.md` are read automatically |
| Long sessions get compressed and the old details vanish | The read-only bridge searches billion-context's compressed session summaries |

## Why one plugin instead of three

When three memory plugins each own a slice, the model has to decide "which one should this go into", and separate plugins duplicate injections and compete for budget. Merged into one:

- **One write routes by content**: long-lived facts to core memory, experiences to archived notes, process to the session graph, failures to mistake notes, rules to coding conventions;
- **One search covers three sources**: `memory_search` queries archived notes, the graph and billion-context summaries together, and returns ids and source labels for drilling down;
- **One set of switches and injections**: all layers share the same data directory, redaction and guard rules.

## The five layers

| Layer | What it stores | Location | Injection | Budget | Tools |
| --- | --- | --- | --- | --- | --- |
| Core memory | Long-lived facts, preferences, environment | `$DSH_HOME/memory/MEMORY.md` | Every turn, `order 60` | 3000 chars | `memory_core` |
| Archived notes | Experiences and conclusions looked up later | `$DSH_HOME/memory/notes/*.md` | Its own section, `order 936`; only the 8 most recent titles | — | `memory_write` / `memory_read` / `memory_list` / `memory_search` / `memory_delete` |
| Session graph | Constraints, decisions, artifacts, raw history | `$DSH_HOME/dsh-soul/<profile>/evolve.sqlite` | 600-byte projection, `order 940` | 600 bytes | `soul_recall` / `soul_expand` |
| Mistake notes | Tool error → how it was fixed | `$DSH_HOME/memory/LESSONS.jsonl` | Every turn, `order 62` | 600 chars | `lessons` |
| Coding conventions | Global rules + project rule files | `$DSH_HOME/memory/CODING.md` + project dir | On demand by default (`coding.mode: ondemand`), `order 61`; `always` injects everything every turn | 3500 chars (editable in settings) | `coding_rules` |

### Which coding-rule files are read

In the current session's working directory, in this order:

```
CODING.md
AGENTS.md
CLAUDE.md
.cursorrules
.github/copilot-instructions.md
.dsh/rules.md
.cursor/rules/*.mdc, *.md
```

The global `CODING.md` takes priority; project files are appended in the order above. Anything beyond the budget (3500 characters by default, adjustable to 400–8000 in Settings → Soul Memory → Rules) is truncated and marked as such.

With the default `coding.mode: ondemand`, each turn injects only the main line of every rule, and project rule files are listed by name with a hint to run `coding_rules action=show` for the full text (about 1.3K characters instead of 2.6K). When there are no rules and nothing pending, the section is skipped entirely. Set `coding.mode: always` to get the full text every turn.

---

### Read-only memory access from other tools (MCP)

The plugin ships a stdio MCP server, `bin/mcp.js` (command name `dsh-soul-memory-mcp`), so tools such as Claude Code and Cursor can read the same memory store. It is **read-only**: it exposes only `soul_recall`, `soul_grep`, and `memory_brief`; all writes still go through DSH.

```json
{
  "mcpServers": {
    "dsh-soul-memory": {
      "command": "node",
      "args": [
        "C:/path/to/dsh-soul-memory/bin/mcp.js",
        "--db", "C:/Users/you/.dsh/dsh-soul/desktop/evolve.sqlite"
      ]
    }
  }
}
```

- Pass `--db` explicitly; otherwise the path is inferred from `DSH_HOME` and the profile, which a child process may not inherit.
- The client's working directory is usually not your project, so pass `cwd` per call; empty results echo `scope` and `cwd` back as a hint.
- A read-only connection never creates a store: a missing database or a newer schema fails with a clear message — open DSH once to create or upgrade it.
- Only JSON-RPC goes to stdout; logs go to stderr, and SIGTERM/SIGINT closes the database before exiting.

## Four mechanisms added in this version

### 1. Supersede markers

When a memory is corrected, don't silently stack a second entry:

```text
memory_write(title: "Deployment", content: "Now deployed with Docker Compose", supersedes: "20261110-153000")
```

The old note stays on disk but is marked "superseded by [new id]" and shown that way in search, listing and injection. Use `memory_delete` if you want it gone.

### 2. Write guard (GUARD.json)

`$DSH_HOME/memory/GUARD.json` defines your own rules:

- `reject`: private-key blocks and common token shapes (`sk-`, `ghp_`, `AKIA`, `glpat-`, …) — rejected, never written to disk;
- `sensitive`: values that look like passwords or credential assignments — accepted but flagged `sensitive: true`; the title is not listed in the system prompt and the body is hidden in search results (read explicitly with `memory_read` when needed);
- the private-key rule is a hard floor baked into code — `GUARD.json` cannot disable it.

Core memory (injected into every session) rejects both categories outright.

### 3. Daily snapshots

On the first load each day the whole memory directory is copied to `$DSH_HOME/memory/.snapshots/<timestamp>/`, keeping the last 7. Rotation orders snapshots by directory mtime, not by name, and an empty memory directory never leaves an empty snapshot behind. If something gets corrupted, copy a snapshot back; `memory_brief` shows "snapshot: N".

### 4. billion-context bridge (read-only)

If [billion-context](https://github.com/ranxianglei/billion-context) is installed, `memory_search` appends a "historical session summaries" section after archived notes and the session graph, keyword-searching the compressed session blocks it wrote to disk.

- Reads its `sessions/*.json` only; never modifies or recompresses anything;
- Corrupt files, files over 32MB and missing directories are skipped silently — the main search is never affected;
- Reads at most the 4 most recent sessions × 5 blocks by default; `maxChars` limits the output length;
- Turn it off with `bridge.enabled = false`.

---

## Idle consolidation (dreaming, optional)

Off by default. When enabled, the plugin clusters recent decisions, constraints and repeated progress from the session graph into digest notes under `notes/` — it only adds; it never edits or deletes existing memory. With `dreaming.ai` enabled it also asks the model to flag junk (small talk, duplicated turns after a reconnect, clearly garbled content); nodes judged `noise`/`duplicate` are only **retired** — gone from the projection and from neighbour expansion, with the raw session log never deleted; by default only nodes with `pin=0`, `hits=0`, not superseded, and at least 7 days old are touched (narrower than the periphery heuristic: it does not look at importance scores), `action=retired` lists them and `action=restore` brings them back; retired nodes are only pruned after 30 days. `dreaming.autoApply` defaults to false: idle time never rewrites memory by itself — run it manually, or set it to true to allow an idle auto-run.

- Toggle: `memory_dreaming` with `action=status/on/off` (runtime state lives in `$DSH_HOME/memory/DREAMING.json` and takes effect immediately), or set `dreaming.enabled: true` in the config; whether an idle run may write is controlled by `dreaming.autoApply` (default false);
- Run by hand: `action=run` is a dry run by default (candidates only); `apply: true` writes, `force: true` ignores the cooldown;
- Bounds: at most `dreaming.maxNotes` notes per run (default 3); automatic runs need `dreaming.minIntervalMinutes` between them (default 180); digests carry a `dream` tag and source seq and go through the same dedupe as `memory_write`;
- The idle delay is `dreaming.idleDelaySeconds` (default 120, minimum 10);
- AI cleanup (on by default): the model only votes, and must return strict JSON; `noise`/`duplicate` nodes are retired, `keep` and fabricated ids are ignored; a failed batch does not discard the others; if every batch fails or no llm exists, cleanup degrades to "no cleanup" while the digest pass and the cooldown still proceed (`cleanup.available=false` with `reason` set to `llm_failed`/`no_llm`);
- Batching and tolerance: candidates go out in batches of 12; when the reply is cut off by the token limit, complete verdicts are recovered from the partial JSON (including a trailing unclosed object), and a failed batch does not discard the successful ones;
- Corruption guard: if `DREAMING.json` cannot be read or parsed, `run` returns `skipped:"corrupt"` and `status` shows a warning at the top; the defaults never overwrite the file (the damaged copy stays as `DREAMING.json.bad-<timestamp>`, keeping the latest 3); rebuild with `action=on`;
- Route fallback: `dreaming.provider/model` → plugin-level provider/model → current agent → the host `cordis.patch.yml` `agent-default-model`; only when none exists does it fail with configuration guidance;
- AI routing: `dreaming.provider` / `dreaming.model`, empty means the global default; scan cap `dreaming.maxScanNodes` (default 60, 10–300), at most `dreaming.maxRetirePerRun` retirements per run (default 20, 1–100); `action=retired` lists the nodes still retired in the store (restored ones disappear) and `action=restore` with `ids` restores them; while a run is in flight, restore returns `[err:E_BUSY]`.

- `cleanup` fields: `available`, `reason` (`disabled` / `no_candidates` / `no_generator` / `no_llm` / `llm_failed` / null), `scanned`, `planned` (noise/duplicate verdicts after dedupe and the per-run cap), `retired` (actually retired after guardrails and the cap; always 0 on a dry run), `keep`, `invalid`, `rejected` (planned minus retired when applying — dropped by guardrails; always 0 on a dry run), `details` (id/verdict/reason per decision) and `error` (first failed batch). The `retiredAt` of `action=retired` is the node `seen` (last extraction or retirement time).

---

## Quick start

```bash
# 1. Clone
git clone https://github.com/china-cdw/dsh-soul-memory
cd dsh-soul-memory

# 2. Install into a DSH profile
dsh plugin --profile desktop add "$PWD"
```

Restart DSH (or toggle the bundle off and on to hot-reload). The system prompt should then contain:

```
# 跨会话记忆（dsh-soul-memory）
# 编码规范（dsh-soul-memory）
# 踩过的坑（dsh-soul-memory 自动记录）   ← only when there are notes
```

To verify, call `memory_brief`: it returns a memory index (core-memory size, the latest 8 entries, persona, snapshots, graph size and billion-context status). The index lists titles only, so read a body with `memory_read`. To write your first memory immediately, use `memory_core` with `append`.

> If you only changed plugin source and don't want to reinstall: toggling the bundle (`plugin_manager set_bundle enabled=false` → `enabled=true`) reloads the module from disk without restarting the whole app.

---

## Tools

The table below lists the 21 tools registered by default. With evolution enabled (`config.enabled: true` plus a provider/model) the `evolve_*` tools (`evolve_status`, `evolve_diagnose`, `evolve_request`, `evolve_tree`, …) are registered too, for at most 25 tools.

The two CodeGraph tools (`code_explore` / `code_impact`) are optional: install [CodeGraph](https://github.com/colbymchenry/codegraph) once (`npm i -g @colbymchenry/codegraph`) and run `codegraph init` in the target repo. Without it they only explain how to install or index; set `config.codegraph.enabled: false` to turn them off.

| Tool | Purpose | Main arguments |
| --- | --- | --- |
| `memory_write` | Write an archived note | `title`, `content`, `tags?`, `force?`, `supersedes?` |
| `memory_read` | Read a note by id | `id` (unique prefix accepted) |
| `memory_list` | List notes (optionally by tag) | `limit?`, `tag?` |
| `memory_search` | Three-way search: notes + graph + billion-context | `query` |
| `memory_delete` | Delete (tombstoned, never resurrected) | `id` |
| `memory_core` | Edit a core-memory section | `action` (append/replace/remove), `section`, `text?` |
| `memory_brief` | Memory index and health (titles, not bodies) | — |
| `memory_doctor` | Read-only health check: budget, index reconciliation, parseable logs, openable backup, graph and retirement, bridge; ends with what this machine cannot test | — |
| `memory_mode` | Per-session memory switch (normal / readonly / off); resets on a new session | `action` (get/set), `mode?` (normal/readonly/off), `session?` |
| `memory_dreaming` | Toggle idle consolidation, run it by hand, and recover over-retired nodes (including AI junk cleanup) | `action` (status/on/off/run/retired/restore), `apply?`, `force?`, `ids?` |
| `persona` | Reply style | `action` (get/set/custom/disable), `preset?`, `text?` |
| `coding_rules` | Coding conventions (editable in a dialog, duplicate-detecting) | `action` (show/list/add/propose/pending/approve/reject/forget/dupes), `text?`, `ids?` |
| `memory_tier` | Memory tiers and safe collection (🔴🟡🟢, reversible) | `action` (status/collect/restore), `apply?`, `minAgeDays?`, `ids?` |
| `lessons` | Mistake notes | `action` (list/forget/clear), `text?`, `limit?` (default 50, max 200) |
| `soul_recall` | Recall from the session graph / raw history / other AI tools' transcripts (each result carries `match` (quote/literal/spread/graph), `share`, and `evidence` (original/graph-summary/association)) | `query`, `k?`, `source?` (auto/quote/graph/external) |
| `soul_expand` | Expand raw text by seq range (default 2000 bytes / 200 events, max 20000 / 1000); when the first event is clipped continue with `from=resume.seq` + `offset=resume.offset`, otherwise continue with `from=to+1`; `next` on a zero budget is the resume point | `from`, `to` (required, 0–1000000); `limit?`, `maxEvents?`, `offset?` (default 2000 / 200 / 0) |
| `code_explore` | Query symbols/files/features in the repo code index: source snippets, entry points and call relations | `query`, `repo?`, `maxBlocks?` (default 3, max 6), `maxChars?` |
| `code_impact` | Impact radius of a symbol or file: who depends on it, how it is called | `symbol?`, `file?` (one of them), `repo?`, `depth?` (default 3), `maxChars?` |

Write rules: `memory_write` runs a near-duplicate check (similarity ≥ 0.55 is rejected; pass `force: true` to write anyway). Text wrapped in `<private>…</private>` is stripped before anything is written or buffered; a body that is only a private block is rejected.

Mistake notes are captured automatically: within one session, if a tool errors and the same tool later succeeds, a note "error + fix that worked" is recorded, and repeats of the same error are merged into a count. Structured signals come first: `isError` and exit codes (parsed from the result line; exit code 0 counts as success, and benign 1 from tools like `grep` is ignored). Only when no structured signal exists is the response text checked as a fallback. File-reader tools and the memory/coding tools themselves are never captured.

### Settings route

The style settings page calls the local route `/dsh-soul-memory/persona` over same-origin `fetch` (registered only when the host provides `webServer`):

- `GET` returns `{ persona, presets, maxCustom }`;
- every request (GET included) must carry the custom header `x-dsh-soul-memory: 1`: cross-site forms and links cannot forge it, and the browser sends a CORS preflight first, which blocks unapproved cross-origin reads;
- `POST` requires `Content-Type: application/json` and a body of at most 16KB; only `GET`/`POST` are accepted (other methods return 405 with `Allow: GET, POST`); an empty `{}` returns 204 and writes nothing; otherwise it answers 200 (parameter, method and permission failures use 400/403/405/413/415; write and internal failures use 500);
- only loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) are accepted, and any Origin must match the Host — this blocks DNS rebinding and cross-site prompt injection; requests without a Host header (HTTP/1.0) bypass the Host allowlist;
- responses carry `Cache-Control: no-store`; style is personal data and is never cached.
### Soul Memory settings page

Settings → Soul Memory is registered by `client.js` into the host settings slot with six tabs: pending rules, memory content, memory flow, rules, name & style, memory tiers. The two memory tabs share the `/memories` and `/notes` routes (one filters by topic, the other lists notes by day, newest first). Data comes from six same-origin `fetch` routes (also registered only when the host provides `webServer`, with the same baseline guard as `/persona`: loopback Host, same Origin, `x-dsh-soul-memory: 1` header):

| Route | Method | Purpose |
| --- | --- | --- |
| `/dsh-soul-memory/state` | GET | Everything at once: UI settings, pending rules, rules list, tiers, health, dreaming state, plus the write token |
| `/dsh-soul-memory/ui` | POST | Display mode (composer bar / right panel / overlay / off), name, temporary mute, pause memory writes, rules budget |
| `/dsh-soul-memory/pending` | POST | `approve` / `reject` / `edit` pending rules |
| `/dsh-soul-memory/rules` | POST | `forget` to delete a rule, `edit` to change one (text / why / pitfall) |
| `/dsh-soul-memory/tier` | POST | `preview` / `collect` / `restore` tier collection |
| `/dsh-soul-memory/dreaming` | POST | Enable / disable idle consolidation |

Writes additionally require an `x-dsh-soul-memory-token` header; the token is generated by `/state` and lives only in process memory (it changes on restart). A missing or wrong token returns 403.

When a tool fails, the returned text ends with a machine-readable `[err:CODE]` suffix (for example `[err:E_NOT_FOUND]` or `[err:E_GUARD]`). The host still reports these results as successful (`isError` stays false), so callers must inspect the suffix to branch on failures.

---

## Configuration

Defaults in `cordis.patch.yml`:

```yaml
config:
  enabled: false            # upstream "evolution" feature, off by default
  # profile defaults to the install path; set DSH_PROFILE or an explicit database to override
  memory:
    enabled: true           # core memory + archived notes + graph
    projectionBytes: 600    # graph projection per turn, in bytes
    maintenance: true       # dedupe and edge decay every 20 turns
  coding:
    enabled: true
    mode: ondemand          # always: full text every turn / ondemand: main lines only / off: no injection
    budget: 3500            # coding-convention injection budget (400–8000; overridable in settings)
  lessons:
    enabled: true
    budget: 600             # mistake-note injection budget (200–4000)
  bridge:
    enabled: true
    sessionsDir: ''         # empty = auto-detect billion-context default dir
    maxSessions: 4
    maxChars: 1200          # bridge section output limit (200–4000)
  dreaming:
    enabled: false          # idle consolidation: off by default; only adds digest notes
    autoApply: false        # whether an idle run may write; default false, manual run only
    idleDelaySeconds: 120   # seconds to wait after a turn ends (10–3600)
    minIntervalMinutes: 180 # minimum gap between automatic runs (0–10080)
    maxNotes: 3             # max notes written per run (1–10)
    ai: true                # let the model flag junk (noise/duplicate → retire, reversible)
    provider: ''            # empty = global default model
    model: ''
    maxScanNodes: 60        # max nodes sent to the model per run (10–300)
    maxRetirePerRun: 20     # max retirements per run (1–100)
```

When `bridge.sessionsDir` is empty, it looks at `BILI_SESSIONS_DIR` first, then `%USERPROFILE%\.local\share\billion-context\sessions` (`~/.local/share/billion-context/sessions` on Linux/macOS).

---

## Data directory

```
$DSH_HOME/memory/
├── MEMORY.md            # core memory (injected every turn, 3000 chars max)
├── PERSONA.md           # reply style
├── DREAMING.json        # idle-consolidation state (toggle, last run time and result)
├── CODING.md            # global coding conventions
├── GUARD.json           # optional, custom guard rules
├── LESSONS.jsonl        # mistake notes (max 400)
├── index.json           # note index (atomic writes + file lock); rebuilt from notes/ if corrupt, reconciled by id at startup (missing entries added, lost files marked missing)
├── notes/               # archived notes, one .md per note
└── .snapshots/          # daily snapshots, last 7 kept
```

The graph database lives at `$DSH_HOME/dsh-soul/<profile>/evolve.sqlite` (reusing dsh-soul's location; existing data from dsh-soul keeps working).

---

## Security

- Private-key blocks and common token shapes: rejected at write time;
- Credential-like assignments: saved but flagged sensitive — never injected into the system prompt, body hidden in search results;
- Mistake notes are redacted before writing; lines containing `password` / `token` / `secret` / `bearer` are dropped;
- Pre-publish scan:

```bash
npm run preflight
```

Scans for private keys, credential shapes, absolute home paths and high-entropy blobs. Any hit fails the run and prints only `relative/path:line  CLASS` — never the matched text. Files that cannot be scanned (`.env*`, oversized files, binaries, unknown extensions) are not skipped silently: they produce a `SKIPPED` line and also fail the run until you add them to the ignore list.

For confirmed false positives, create `.preflight-ignore.json` in the repository root:

```json
["docs/example.md:12", "README.md:96 ABS_WIN"]
```

Three granularities are supported: `relative/path`, `relative/path:line`, `relative/path:line CLASS`.

---

## Relationship with billion-context

They are not the same kind of tool and don't compete:

- **billion-context** handles "one session doesn't fit" — it compresses consumed conversation and lets the model decompress when needed;
- **dsh-soul-memory** handles "you can't remember across sessions" — it keeps what should survive in the system prompt and on local disk.

The bridge does exactly one thing: it folds billion-context's compressed session summaries **read-only** into `memory_search`. It keeps managing compression; the memory layer never writes to it or depends on its internal format (unknown formats are skipped).

Running both does not hurt prefix caching: memory travels in the system prompt, compression only touches message history.

---

## Upgrading

1. Update the source in the plugin directory (`git pull` or install a new version);
2. After changing the source, sync the installed copy: run `plugin_manager set_bundle dsh-soul-memory=false`, then `node <workspace>/sync-install.mjs`, then `set_bundle ... =true` to hot-reload;
3. Your data is untouched: `$DSH_HOME/memory` and the graph database stay as they are, and the previous day's snapshot in `.snapshots/` is available for rollback.

## Upstream and syncing

This plugin is a fork of dsh-soul 2.0.1; most files under `src/` are byte-identical mirrors of upstream. Which files are ours, the wiring points that must be replayed in `index.js`, and the sync procedure are all documented in [UPSTREAM.md](./UPSTREAM.md).

```bash
node scripts/sync-upstream.mjs --check                  # verify mirrors are unmodified
node scripts/sync-upstream.mjs --from <dsh-soul dir>    # sync a new upstream version
```

The `dshMemory` field in `package.json` records the upstream version and ported source; `upstream-manifest.json` stores a sha256 for every mirrored file.

---

## Limitations

- Search is keyword + CJK-bigram matching, not semantic search; cross-session semantic recall currently relies on the graph and billion-context summaries;
- The billion-context bridge only covers blocks that were actually compressed (default: the 4 most recent sessions × 5 blocks), and those summaries are second-hand;
- Coding rules are discovered from the session's working directory only — `AGENTS.md` files in subdirectories are not merged upward;
- Upstream's "evolution" (self-modifying harness) is off by default, and this plugin does not recommend enabling it.

---

## Development and self-checks

```bash
node --check index.js
node scripts/sync-upstream.mjs --check
npm run preflight
```

```bash
npm test          # every self-check script; any failure exits non-zero
```

The checks ship in `scripts/`: 88 core assertions, 14 coding, 16 mistake notes, 30 remember-intent, 11 event-replay, 14 billion-context bridge, 26 regression, 16 memory-tiering, 15 rule-promotion, 20 settings-page, 4 backup/journal, 4 memory-topic, 5 review-brief and 17 codegraph assertions — 280 in total — covering edge cases in writes, search, supersede, guard, snapshots, index locking, concurrency, cache invalidation and the bridge. Run one alone with `node scripts/dsh-memory-audit.mjs`.

---

## Credits and license

This project is dual-licensed: **AGPL-3.0-or-later + commercial license**.

- **Free use**: use, modify and distribute under the [GNU AGPL-3.0](LICENSE). Any modified version must be released under the same AGPL-3.0 — including when you do not ship a binary but only offer it to others as a network service — and must keep this project's copyright notice. The practical test: if you serve it to others, you owe those users the source under AGPL.
- **Closed-source commercial use**: closed-source integration, closed-source distribution and closed-source SaaS require a commercial license first. Apply by opening an [issue](https://github.com/china-cdw/dsh-soul-memory/issues) stating your company, product and intended use. A commercial license changes only the terms, not the code — you do not have to open-source your modifications.
- **Earlier releases**: versions published before 0.3.51 were MIT and cannot be revoked; AGPL-3.0 applies from 0.3.51 onward.

Upstream and third parties:

- Base: [icyaaaww/dsh-soul](https://github.com/icyaaaww/dsh-soul) 2.0.1 (MIT) — session graph, projection, compaction backend;
- Core-memory layer ported from dsh-core-memory 1.0.1 (MIT) — `MEMORY.md`, archived notes, persona;
- The upstreams remain MIT; their copyright and permission notices are retained in [NOTICE](NOTICE);
- Design inspiration from two open-source projects (no code copied):
  - [NattoCB/dsh-plugin-memory](https://github.com/NattoCB/dsh-plugin-memory): layering, index/detail separation, truncation budgets;
  - [dearbld/dsh-living-memory](https://github.com/dearbld/dsh-living-memory): conflict supersede markers, data-driven guard rules, pre-publish scanning, snapshot rotation;
- billion-context is a separate MIT plugin; this plugin only reads its session archive and contains none of its code.
