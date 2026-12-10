# dsh-soul-memory

A long-term memory plugin for DeepSeek Harness.

Rules you set once stay set in the next session. When a long conversation gets compressed, you can still pull the original words back out. It runs entirely on your machine — no network, no API key.

[简体中文](README.md) | English

---

## See if this is your problem

If any of these sound familiar, this plugin is for you:

- You told the model "this project uses pnpm, not npm" last time, and it suggests `npm install` again.
- Halfway through a long chat the model forgot a constraint you set earlier — the context was compressed and all that's left is a summary of a summary.
- You hit the same trap three times because nobody wrote down how you fixed it the first time.
- Delivery details are scattered across a dozen files, and nobody can say which confirmation letter and which page a number came from.
- Something is waiting on a supplier reply, and after the conversation ends nobody remembers it.

It stores these things in separate layers, each with its own budget: long-lived rules, experiences and conclusions, session process, past mistakes, project coding conventions. Writing one doesn't eat another's allowance.

Anything you don't want remembered, wrap in `<private>…</private>` — it's stripped before anything hits disk, and a note made entirely of private text is rejected outright.

> Want to see what it looks like before installing? There's a walkthrough at [ambervouch.com/soul-memory](https://ambervouch.com/soul-memory) (no install needed).

---

## Install it and verify in two minutes

```bash
git clone https://github.com/china-cdw/dsh-soul-memory
dsh plugin --profile desktop add "$PWD"
```

Then **quit DSH completely and reopen it**. Refreshing the page doesn't count — the part installed into the host process only loads at startup.

Back in a session, call `memory_brief`. If you see a memory index (core size, recent note titles, graph size, snapshot count), you're good. To write your first memory right away, use `memory_core` with `action="append"`.

Requirements: Node.js ≥ 24, DSH ≥ 0.2.1-rc.2. No database to install, no network needed.

Changed source code but don't want a full restart? Toggle the bundle off and back on to hot-reload:

```
plugin_manager set_bundle enabled=false
plugin_manager set_bundle enabled=true
```

---

## Everyday use

### Remember a rule

```text
memory_core(action="append", section="Environment", text="This project uses pnpm, not npm")
```

Core memory is injected every turn and capped at 3000 characters. If it fills up, writes are rejected with the exact overage — nothing is silently cut. If you edit the file by hand past the cap, injection tells you how many trailing characters were left out.

### Save a conclusion and where it came from

```text
memory_write(
  title="Patient monitor power rating",
  content="Rated power 3.5 kW",
  evidence=[{source:"vendor-letter.pdf", location:"p.3 §2.1", quote:"Rated power 3.5 kW", priority:"vendor letter"}]
)
```

Up to 8 pieces of `evidence`; each records the source name, page/section/clause, a quote of at most 200 characters, and a priority. Reads, searches and exports all carry the location. Absolute paths are reduced to the file name, and `<private>` sections and credentials are stripped before writing.

When a conclusion changes, use `supersedes` with the old note's id. The old note stays but is marked "superseded".

### Find what was actually said

Three tools, pick the one you need:

- `soul_recall`: give it a keyword. It first pulls constraints, decisions and artifacts from the graph, then falls back to raw session text if the graph isn't enough. Every result is labelled as a raw-text copy, a graph summary or an inferred link — **only raw text can be quoted as what someone actually said**. When your query contains a path, error code, version number or uppercase identifier, it checks raw text first.
- `soul_grep`: precise search for paths, commands, error codes and line numbers. Matches literally or by regex and returns only a seq and a short snippet, not whole paragraphs. Use `countOnly` to count first, `cursor` to page through.
- `soul_expand`: expand a range of seq numbers into verbatim text. Pass `session` to read an older conversation. When a budget cut stops it, continue from the returned `next`.

Retrieval is budgeted: 3 calls and about 12KB per turn by default (`memory.retrievalCalls` / `memory.retrievalBytes`). Two empty searches in a row stop the loop and ask you to try different words. The raw-text index is derived data — the ledger is the original, so deleting the index and running `memory_reindex` rebuilds it.

### Take over a project

Call `memory_handoff`. It gives you, in one shot: titles of recent conclusions, core-memory section names, the open-question count, the pending-review count, and checklist progress. Titles and counts only — no body text, no fixed cost in every system prompt.

### Don't miss a delivery requirement

`memory_checklist` keeps a per-project list:

```text
memory_checklist(action="init")     # create from template
memory_checklist(action="list")     # only unchecked items
memory_checklist(action="check", id="xxx")
```

Edit the template at `$DSH_HOME/memory/CHECKLISTS.template.json`. `memory_brief` adds one line like "delivery specs 3/7 checked".

### Something is still unresolved

`memory_question` tracks those: waiting on a supplier reply, a decision not made yet, a loose end. It stays out of the system prompt and only shows a count and "oldest untouched N days" in `memory_brief`. Closing one writes the conclusion to an archived note by default; abandoning one keeps only the reason.

### Read the same memory from other AI tools

A read-only MCP server ships with the plugin, for Claude Code, Cursor and similar tools:

```json
{
  "mcpServers": {
    "dsh-soul-memory": {
      "command": "node",
      "args": [
        "<plugin-dir>/bin/mcp.js",
        "--db", "<DSH_HOME>/dsh-soul/desktop/evolve.sqlite"
      ]
    }
  }
}
```

It exposes only `soul_recall`, `soul_grep` and `memory_brief` — no write interface, so it can't fight DSH over the store. Pass `--db` explicitly; other tools usually run in a different working directory, so pass `cwd` too or you'll be looking at the wrong scope. If the database doesn't exist yet, open DSH once to create it.

### The settings page

Settings → Soul Memory has eight tabs: Pending, Memory content, Memory stream, Rules, Name & style, Tiers, Review, Aliases.

Review puts sensitive items awaiting review and conflict candidates together. Confirming means "keep this marker" — it does not un-redact the content or let it back into injection. Aliases maintains a domain term table (`ePM10M` → patient monitor); search expands one level and labels "alias hit", and an alias hit is never treated as original evidence.

These pages show only titles, reasons, ids and rule names — never body text.

---

## How privacy is handled

Three cases, three different treatments:

**Private keys and common token shapes** (`sk-`, `ghp_`, `AKIA`, `glpat-`, etc.): rejected at write time, never stored. Core memory rejects credential assignments too.

**Possible passwords or credential assignments**: stored but marked sensitive, left out of the system prompt, hidden in search results. Use `memory_read` to see the body explicitly.

**Personal information** (national ID numbers, phone numbers, tagged patient names or medical record numbers): marked, not deleted — stripping the body would ruin medical material. Injection and search show only titles; graph nodes are filtered the same way; raw-text spans are marked on ingest and blanked on query. A mis-mark can be undone per item with `memory_sensitive`.

Sensitive state counts in both the index and the note file: hand-edit `sensitive: true` into a file's front matter and reads, searches, exports and the settings page all treat it as sensitive immediately, without waiting for index reconciliation.

Use `memory_sensitive list` to see what's marked. Historical markers carrying "please review" go into the queue shown by `memory_sensitive pending`; `confirm` records the decision in an audit ledger without changing the marker.

> One trap: a stray `</private>` with no opening tag is treated as "the previous chunk opened a block" and strips everything to the end of that message — including your public text. Always pair the tags.

---

## Configuration

The bundled `cordis.patch.yml` shows the common keys; everything omitted uses the code default:

```yaml
config:
  enabled: false            # upstream "evolution" feature, off by default; not recommended
  memory:
    enabled: true           # master switch for core + notes + graph
    projectionBytes: 600    # bytes of graph projection per turn
    staleConstraintDays: 90 # flag constraints older than this as possibly stale; 0 disables
    questions: true
    checklists: true
    handoff: true
    conflicts: true
    aliases: true
    maintenance: true
  coding:
    enabled: true
    mode: ondemand          # ondemand = main lines only / always = full text / off = no injection
    budget: 3500
  lessons:
    enabled: true
    budget: 600
  codegraph:
    enabled: true           # without CodeGraph installed, these two tools only explain how to install
    maxChars: 8000
  bridge:
    enabled: true
    sessionsDir: ''         # empty = auto-detect billion-context's default directory
    maxSessions: 4
    maxChars: 1200
```

Setting `questions` / `checklists` / `handoff` / `conflicts` / `aliases` to `false` unregisters the matching tool and skips creating its ledger file — search and injection stay byte-for-byte unchanged.

Other common ones: `memory.dynamics: true` (old nodes sink by ACT-R activation, never deleted), `memory.retrievalCalls: 3`, `memory.retrievalBytes: 12000`, `memory.maxSpans: 60000`, `memory.grep: true`, `memory.spanRetentionDays: 90`, `memory.externalRetentionDays: 7`, `memory.turnLog: true`.

Dreaming (idle tidying) is off by default. Turn it on with `memory_dreaming action=on`; even then it won't change the store on its own — run it manually and pass `apply=true` to write. `dreaming.autoApply: true` enables automatic idle runs.

A key not in the example isn't unconfigurable — put it in your own `cordis.patch.yml`. Ranges live in `settings()` in the code.

---

## Where the data lives

```
$DSH_HOME/memory/
├── MEMORY.md                 core memory, injected every turn, under 3000 chars
├── PERSONA.md                reply style
├── CODING.md                 global coding conventions
├── LESSONS.jsonl             mistake notes
├── GUARD.json                optional custom write guard
├── index.json                directory cache; rebuilt from notes/ if broken
├── notes/                    archived notes, one .md each
├── ALIASES.json              alias table
├── SENSITIVE_REVIEWS.jsonl   review ledger
├── QUESTIONS.jsonl / CHECKLISTS.jsonl   open questions / delivery checklist
└── .snapshots/               daily snapshots, last 7 kept
```

The graph database is at `$DSH_HOME/dsh-soul/<profile>/evolve.sqlite`, shared with dsh-soul.

**What's authoritative**: files, not `index.json`; graph nodes are summaries, so use `soul_expand` for verbatim text; backups are archives, never read at runtime. The full mapping is in [AUTHORITY.md](./AUTHORITY.md).

---

## Backups, moves and checkups

- `memory_backup action=export` writes JSON; `import` is a dry run by default and snapshots before writing.
- The first load each day takes a snapshot of the memory store, keeping the last 7. If you break something, copy one back.
- `memory_doctor` reports budgets, index reconciliation, ledger parsing, backup readability, graph size, bridge status — and lists what this machine can't test.
- A terminal-only report, with no per-turn cost:

```bash
node scripts/memory-report.mjs --db <evolve.sqlite> --scope <scope> --out <file>
```

Counts nodes/edges, tiers, orphans, duplicate candidates, cold memories, stale constraints, sensitive items awaiting review and open questions. Only ids, titles and counts — no body text.

- Export Markdown for people or for git:

```bash
node scripts/export-memory-md.mjs --db <evolve.sqlite> --scope <scope> --out <file>
```

Stable sort by kind/id, no span text or note bodies, sensitive content shows only a mask and reason. Notes with no project scope are exported as "unscoped (historical)" instead of silently dropped.

- Run the release gate before shipping. It backs up first, then syncs the installed copy, and refuses to sync if a check fails:

```bash
npm run gate -- --home <DSH_HOME> --source <source-dir> --installed <installed-copy>
# add --deploy only once you're satisfied
```

Rollback instructions are in the backup's `manifest.json`.

To upgrade: update source → disable the bundle → run `node <workspace>/sync-install.mjs` → re-enable. `$DSH_HOME/memory` and the graph database are untouched.

---

## How this differs from billion-context

They do different jobs. billion-context handles "one conversation won't fit" by compressing consumed dialogue; this plugin handles "I can't remember across sessions" by putting what matters into the system prompt and local store.

The bridge does one thing: searches billion-context's compressed session summaries read-only and merges the hits into `memory_search`. It never modifies, re-compresses or copies that data — a second copy would mean two sources of truth. Unrecognised formats are skipped. Prefix caching is unaffected when both are on.

---

## What it deliberately doesn't do

Not unfinished — deliberate choices:

- No writing session events. A host format change would break sessions, and the payoff isn't worth the risk.
- No hooks that change agent behaviour. Memory supplies facts and pointers; the current session decides whether to use them.
- No auto-install, no automatic edits to host config.
- No "helpful extraction" at write time. `memory_write` stores what was explicitly given; extraction is dreaming's job, and that defaults to dry-run.
- No semantic vector search. Keyword + Chinese bigram + graph spreading is enough, explainable and inspectable.

Known limits: search isn't semantic; the bridge only covers compressed session blocks; coding rules are looked up from the current working directory, so an `AGENTS.md` in a subdirectory isn't merged upwards.

---

## Development checks

```bash
npm test                                   # all self-checks; any failure exits non-zero
npm run preflight                          # scans for private keys, credentials, absolute home paths, high-entropy blocks
node --check index.js
node scripts/sync-upstream.mjs --check     # detect local edits to upstream-mirrored files
```

Self-checks ship in `scripts/`: 28 suites, a few hundred assertions covering writes, search, supersession, guards, snapshots, index locks, concurrency and ledger rebuilds. Run one: `node scripts/dsh-memory-audit.mjs`.

For a preflight false positive, add `.preflight-ignore.json` at the repo root with a relative path, `relative/path:line`, or `relative/path:line CATEGORY`.

---

## Upstream and license

Built on [icyaaaww/dsh-soul](https://github.com/icyaaaww/dsh-soul) 2.0.1, with the core-memory layer ported from dsh-core-memory 1.0.1 (both MIT; notices in [NOTICE](NOTICE)). Design ideas came from [dsh-plugin-memory](https://github.com/NattoCB/dsh-plugin-memory) and [dsh-living-memory](https://github.com/dearbld/dsh-living-memory) without copying their code. Which files are byte-for-byte mirrors and how to sync is in [UPSTREAM.md](./UPSTREAM.md).

Dual licensing:

- **Free use**: under [AGPL-3.0-or-later](LICENSE). Modified versions stay under the same license; offering a modified service over a network counts as distribution, so users must get the source. Versions released as MIT before 0.3.51 remain MIT — that can't be revoked.
- **Closed-source commercial use**: closed integration, distribution or SaaS needs a commercial license first. Open an [issue](https://github.com/china-cdw/dsh-soul-memory/issues) with your company, product and intended use. The license changes only; the code is identical to the open-source version.
