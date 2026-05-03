# mcp-mozart — Implementation Plan (v3 — comprehensive)

A unified retrieval **recommender** MCP server that auto-discovers other MCPs registered in a Claude Code project (or user-global config), embeds their tool descriptions locally, and returns a ranked list of which tools to consult for any given query — with cosine-ranked scores and short reasons. The consumer LLM (e.g. Claude Code itself) invokes the recommended tools with proper typed parameters.

This document is the authoritative implementation plan. It is intended to be readable top-to-bottom by a contributor cold off the street, and to serve as a per-phase reference once implementation begins.

---

## Table of contents

1. [Executive summary](#1-executive-summary)
2. [Locked decisions](#2-locked-decisions)
3. [Glossary](#3-glossary)
4. [Concept primer](#4-concept-primer)
5. [Architecture](#5-architecture)
6. [Repository structure](#6-repository-structure)
7. [Dependency rationale](#7-dependency-rationale)
8. [Type system](#8-type-system)
9. [Module specifications](#9-module-specifications)
10. [Configuration reference](#10-configuration-reference)
11. [CLI reference](#11-cli-reference)
12. [JSON schemas / API contracts](#12-json-schemas--api-contracts)
13. [Phased implementation](#13-phased-implementation)
14. [Testing strategy](#14-testing-strategy)
15. [Performance budgets](#15-performance-budgets)
16. [Security posture](#16-security-posture)
17. [Failure modes catalog](#17-failure-modes-catalog)
18. [Logging strategy](#18-logging-strategy)
19. [Comparison to alternative designs](#19-comparison-to-alternative-designs)
20. [Per-MCP-vendor compatibility notes](#20-per-mcp-vendor-compatibility-notes)
21. [Development tools — what's available, when to use it](#21-development-tools--whats-available-when-to-use-it)
22. [Definition of done](#22-definition-of-done)
23. [Roadmap (V2 and beyond)](#23-roadmap-v2-and-beyond)
24. [Appendices](#24-appendices)

---

## 1. Executive summary

mcp-mozart sits between an MCP client (typically a coding assistant such as Claude Code) and an arbitrary number of registered MCP servers. When the client asks mozart's `mozart_recommend(query)` tool for help, mozart embeds the query with a small local sentence-transformer, computes cosine similarity against every registered tool's pre-computed embedding, and returns the top-3 tools whose similarity exceeds a configurable threshold (default 0.5). For each recommendation, mozart attaches a short human-readable `reason` so the consumer (and any human reading the trace) understands *why* mozart suggested that tool.

mozart deliberately does **not** call the recommended tools. MCP tools take typed parameters that often cannot be derived from a raw user query without an LLM call — and a per-query LLM call would break the "$0/query" promise that makes mozart cheap and fast. The consumer is already an LLM in every realistic deployment; it can invoke the recommended tool with the correct parameters.

mozart's value proposition rests on three claims:

- **Reduced wasted tool calls.** Today, an LLM with N MCP servers either guesses which tool to call (and often guesses wrong, especially when tools have similar-sounding descriptions) or fans out to multiple tools and pays for each round-trip. mozart provides an O(1) ranked recommendation in <500ms.
- **No per-query LLM cost.** Local embeddings, cached vectors, no inference at query time other than embedding the query itself.
- **Self-configuring.** mozart auto-discovers MCPs from `.mcp.json`, no manual routing tables. Optionally augments thin tool descriptions and parses CLAUDE.md routing hints (only when an Anthropic API key is present).

Distribution: mozart ships as both a standalone npm package (`mcp-mozart` global install) and a Claude Code plugin (slash commands + `.mcp.json` snippet). It supports stdio transport (Claude Code default) and HTTP transport (Cursor, Cline, custom MCP clients).

---

## 2. Locked decisions

These are decisions made during the PM interview phase. Re-opening any of them invalidates downstream design choices documented in this file.

| Decision | Choice | Rationale |
|---|---|---|
| Audience | Public ship | Open-source ecosystem tool; community feedback drives quality |
| Domain (v1) | Coding workflows | Bounded scope; can extend to general knowledge later |
| Routing strategy | Local embeddings (transformers.js), no per-query LLM call | Cost = $0/query; latency budget achievable; no API key required |
| Latency budget | <500ms expected end-to-end | Embedding query (~50ms) + cosine over <100 vectors (<5ms) + serialization |
| Top-k | 3 tools, cosine threshold ≥ 0.5 | Empirically a strong default — k>3 dilutes signal, threshold prevents low-confidence noise |
| Output | Ranked list with reasons (no fan-out, no merge) | Honest contract; consumer LLM does invocation with proper params |
| Setup-time LLM | Optional — augments thin descriptions + parses CLAUDE.md if `ANTHROPIC_API_KEY` present; gracefully degrades | Public tool can't require a paid API key |
| Tool scope | Recommendation only; consumer invokes | Avoids the parameter-construction problem entirely |
| Refresh | `chokidar` watcher on `.mcp.json` files, debounced 1s | Zero-friction live updates without polling |
| Distribution | Both Claude Code plugin AND standalone npm package (stdio + HTTP) | Reach Claude Code users + Cursor/Cline/custom MCP clients |
| Eval | **Opt-in** via `mozart eval --bootstrap` (NOT part of `mozart init` — friction killer) | First-run UX must be fast |
| State | `./.mozart/` per-project + `~/.mozart/` user-global | Per-project gold sets and overrides; user-global model cache and shared index |
| Cache key | `${configPath}::${serverKey}::${toolName}::${sha256(description+inputSchema)}` (namespaced — same server name in different projects is distinct) | Avoids cross-project cache collision; auto-invalidates on tool change |
| License | MIT | Maximum ecosystem adoption |
| Telemetry | None | Trust signal for a public memory-adjacent tool |
| Stack | Node.js + TypeScript | Matches MCP SDK first-class language; user's existing skill |
| Min Node version | 20.0.0 | transformers.js + native fetch + structured ESM |

---

## 3. Glossary

These terms are used throughout this document. Whenever a term has a precise meaning specific to mozart, it is defined here and referenced rather than restated inline.

- **MCP** — Model Context Protocol. The Anthropic-defined protocol that lets AI tools (clients) talk to capability servers (MCP servers) via JSON-RPC over stdio, HTTP, or SSE.
- **MCP server** — A standalone process that exposes one or more *tools* over MCP. Examples in this user's environment: `mempalace`, `serena`, `claude-tokenstein`.
- **MCP client** — A process that connects to MCP servers and calls their tools. Claude Code is the primary MCP client targeted by mozart.
- **Tool** — A single function exposed by an MCP server. Each tool has a name, a free-text description, and a JSON Schema for its input parameters.
- **Discovery** — The mozart phase that connects to every registered MCP server, calls `tools/list`, and harvests tool metadata.
- **Capability index** — The in-memory + on-disk store of all known tools, keyed by the namespaced cache key, with their descriptions, schemas, and embedding vectors.
- **Recommender** — The mozart subsystem that, given a query string, returns a ranked list of tools likely to answer it. The recommender does *not* call those tools.
- **Embedding** — A dense vector representation of a piece of text. mozart uses 384-dimensional L2-normalized vectors from `Xenova/all-MiniLM-L6-v2`.
- **Cosine similarity** — The dot product of two L2-normalized vectors. Range: [-1, 1]. mozart uses ≥0.5 as the recommendation threshold.
- **Top-k** — The k highest-scoring entries. mozart uses k=3 by default.
- **RRF** (Reciprocal Rank Fusion) — A merge-by-rank algorithm. Documented in the appendix for completeness; **not used in mozart v1** because mozart does not fan out and merge.
- **Augmentation** — The optional Phase 9 process where mozart asks Claude to expand a too-thin tool description into something richer for embedding.
- **CLAUDE.md mining** — The optional Phase 9 process where mozart parses CLAUDE.md routing hints into structured form and folds them into the capability index.
- **Gold set** — A user-confirmed list of `(query, expected_tool[s])` pairs used to measure recommender accuracy.
- **Bootstrap** — The opt-in eval workflow (`mozart eval --bootstrap`) that asks Claude to generate candidate questions per tool, then walks the user through confirming or correcting them.
- **Watcher** — The `chokidar`-backed file watcher that detects changes to `.mcp.json` and triggers a debounced rescan.
- **Self-exclusion** — The mechanism by which mozart's discovery skips its own server entry to avoid recursion. Implemented via the `MOZART_SELF=1` env var on mozart's own server bootstrap.
- **Reason** — The short (<200 char) human-readable string attached to each recommendation explaining why mozart chose that tool. v1: first 120 chars of the (possibly augmented) tool description. V2+: derived from CLAUDE.md routing hints when available.
- **Stdio transport** — MCP over child-process stdin/stdout. The default for Claude Code.
- **HTTP transport** — MCP over HTTP. Used by Cursor, Cline, and custom clients.
- **Config path** — The absolute filesystem path to a `.mcp.json` (or `.claude.json` `mcpServers` section). Used as the first segment of the namespaced cache key.
- **Server key** — The string key under `mcpServers` in `.mcp.json`. Used as the second segment of the namespaced cache key.
- **Hash** — `sha256(toolDescription + JSON.stringify(toolInputSchema))` — used as the fourth (invalidation) segment of the cache key.

---

## 4. Concept primer

This section is for contributors who haven't worked with MCP, embeddings, or cosine similarity before. Skip if you have.

### 4.1 What is MCP?

The Model Context Protocol is JSON-RPC 2.0 with a fixed set of method names. The two methods mozart cares about for discovery are:

- `tools/list` — returns an array of `{ name, description, inputSchema }` objects describing what the server can do.
- `tools/call` — invokes a tool by name with a JSON parameter object. Returns content blocks.

mozart only ever calls `tools/list`. It never calls `tools/call` on behalf of the consumer. (Once the consumer LLM receives mozart's recommendation, it then makes its own `tools/call` directly to the recommended server.)

### 4.2 Discovery

Discovery is the bootstrap phase. mozart reads the configured `.mcp.json` files, spawns each MCP server's command (e.g. `node /path/to/server.js`), connects via the chosen transport, sends `tools/list`, captures the response, and disconnects. Discovery happens at:

- `mozart init` — first-time setup.
- Every watcher fire (debounced) when `.mcp.json` changes.
- Manual `mozart rescan` invocation.

Discovery is intentionally short-lived. mozart does not maintain persistent connections to discovered servers; the only runtime work mozart does is embedding the query and computing cosines, which requires no MCP traffic.

### 4.3 Recommendation

Given a query string and a populated capability index, mozart:

1. Embeds the query into a 384-dim vector.
2. Computes cosine similarity against every tool vector in the index.
3. Sorts descending by score, takes the top 3.
4. Drops any whose score is below the threshold (0.5 default).
5. Attaches a short `reason` per remaining recommendation.
6. Returns the result envelope.

There is no fan-out, no parallel tool invocation, no result merging. The consumer receives only metadata about which tools to consider; it makes the actual calls itself.

### 4.4 Embeddings

An embedding is a fixed-size numeric vector that represents the meaning of a piece of text. Pieces of text with related meanings produce vectors that are close to each other in vector space; cosine similarity quantifies that closeness.

mozart uses `Xenova/all-MiniLM-L6-v2`, a transformers.js port of Sentence-Transformers' MiniLM-L6-v2 model:

- **Dimensions:** 384.
- **Size on disk:** ~25MB (downloaded once into `~/.mozart/models/`).
- **Inference time on CPU:** ~10–50ms per query after warm-up. Cold start is ~5–15s (model download + first inference).
- **Quality:** Strong for short technical text such as tool names and descriptions; well-validated as a general-purpose retrieval model.

Why not a hosted embedding API (OpenAI, Voyage, Cohere)?

- Hosted APIs have higher quality but cost money per call and require an API key. mozart is a public tool that must work out of the box with no signup.
- Hosted APIs add a network round-trip to the latency budget.
- Local embeddings make mozart fully offline-capable after first install.

Why MiniLM-L6-v2 specifically?

- Smallest viable model for English semantic similarity. Larger models (MPNet, BGE) trade size for marginal quality gains that don't matter for tool routing.
- Well-tested by the transformers.js community; minimal install friction.
- Permissive license (Apache 2.0).

### 4.5 Cosine similarity

For two L2-normalized vectors `a` and `b` of dimension `d`:

```
cos(a, b) = a · b = Σᵢ aᵢ × bᵢ
```

When both vectors are L2-normalized (which mozart enforces when it stores them), the dot product *is* the cosine similarity. Range: [-1, 1], where 1 is identical, 0 is orthogonal, -1 is opposite.

For mozart's purposes:

- ≥ 0.7: very confident match.
- 0.5–0.7: confident match.
- 0.3–0.5: weak signal.
- < 0.3: noise.

The 0.5 threshold is a default, not a tuning constant. Phase 11 introduces `mozart eval` which can suggest a per-installation tuned threshold against the gold set.

---

## 5. Architecture

### 5.1 Process model

mozart runs as a single Node process exposing one MCP server (via stdio by default, optionally HTTP). The process has:

- A **discovery subsystem** that spawns short-lived child processes (other MCP servers) to introspect them.
- An **embedding subsystem** that lazy-loads the transformers.js model on first use and keeps it warm in memory.
- A **capability index** that holds tool metadata + vectors, persisted to disk as JSON.
- A **watcher subsystem** that runs `chokidar` against the configured `.mcp.json` paths.
- A **server subsystem** that handles the inbound MCP JSON-RPC traffic and dispatches `mozart_recommend` calls to the recommender.
- A **CLI subsystem** that exposes `mozart init`, `mozart status`, `mozart rescan`, `mozart eval [--bootstrap]` for human use.

The MCP server and CLI are separate entry points but share the same core modules. The CLI never starts a server; the server never starts a CLI.

### 5.2 Data flow diagram

```
┌──────────────────────────────────────────────────────────────┐
│ Claude Code (or any MCP client)                               │
│   1. calls mozart_recommend("how does auth work?")            │
│   2. receives ranked tool list                                │
│   3. invokes top tool(s) itself with proper params            │
└────────────────────────┬─────────────────────────────────────┘
                         │ tools/call mozart_recommend
            ┌────────────▼────────────┐
            │   mcp-mozart server     │ (stdio or HTTP)
            │  ┌───────────────────┐  │
            │  │ Recommender       │  │
            │  │  • embed(query)   │  │
            │  │  • cosine top-k   │  │
            │  │  • threshold ≥0.5 │  │
            │  │  • attach reasons │  │
            │  └───────────────────┘  │
            └─────────────────────────┘
                         ▲
                         │ load capability index from disk
                         │ (or in-memory if recently loaded)
            ┌────────────┴────────────┐
            │  ~/.mozart/index.json   │
            │   • per-tool entries    │
            │   • base64 vectors      │
            │   • cache keys          │
            └─────────────────────────┘
                         ▲
                         │ written by discovery + watcher
            ┌────────────┴────────────┐
            │  Discovery (init/scan)  │
            │   1. read .mcp.json     │
            │   2. spawn each MCP     │
            │   3. tools/list each    │
            │   4. embed batch        │
            │   5. persist index      │
            └─────────────────────────┘
```

Response envelope:

```json
{
  "query": "how does auth work?",
  "recommendations": [
    {
      "server": "gitnexus",
      "tool": "query",
      "score": 0.84,
      "reason": "GitNexus tool answers 'how does X work' — code structure + call chains"
    },
    {
      "server": "git-memory",
      "tool": "search_git_history",
      "score": 0.61,
      "reason": "Useful for historical context on auth changes"
    }
  ],
  "meta": {
    "indexed_tools": 23,
    "considered": 23,
    "above_threshold": 2,
    "threshold": 0.5,
    "embedding_ms": 42,
    "scoring_ms": 3
  }
}
```

### 5.3 Persistence model

mozart maintains four kinds of on-disk state. Each has a clear ownership and lifetime:

| Path | Owner | Contents | Lifetime |
|---|---|---|---|
| `~/.mozart/index.json` | Capability index | All discovered tools + vectors | Persisted between runs; rewritten on rescan |
| `~/.mozart/models/` | transformers.js | Embedding model weights (~25MB) | Downloaded once; never deleted unless user removes manually |
| `~/.mozart/config.json` | User-global config | Threshold overrides, custom config paths | Edited by user |
| `./.mozart/gold.json` | Per-project eval | User-confirmed Q→tool gold set | Created by `mozart eval --bootstrap`; updated thereafter |
| `./.mozart/overrides.json` | Per-project routing overrides | Manual "always pick tool X for queries matching Y" | Hand-edited or created by `mozart eval --tune` (V2) |

All `~/.mozart/` and `./.mozart/` directories are gitignored by the project's `.gitignore` template.

### 5.4 Lifecycle

#### init lifecycle

1. CLI parses `mozart init` args.
2. Locate config files (probe: `./.mcp.json`, `~/.claude.json` `mcpServers` field, `~/.mcp.json`, `MOZART_MCP_CONFIG` env override).
3. For each server entry, spawn the configured `command` with `args` and `env`.
4. Connect via `StdioClientTransport`, send `tools/list`, capture response, disconnect.
5. Skip any entry whose env has `MOZART_SELF=1`.
6. Lazy-load the embedding model (download if not present).
7. Embed each tool's `${name}\n${description}` text in a single batch call.
8. Persist `~/.mozart/index.json`.
9. Print a summary: `Discovered N MCP servers, M tools indexed, K seconds elapsed`.

#### server lifecycle

1. CLI or plugin spawns `node dist/server/stdio.js`.
2. Server reads `~/.mozart/index.json` into memory.
3. Server starts the MCP stdio transport, registers `mozart_recommend` tool.
4. On every `tools/call mozart_recommend(query)`:
   - Embed query (lazy-load model on first call).
   - Compute cosine vs in-memory vectors.
   - Top-3, threshold ≥0.5, attach reasons.
   - Return envelope.
5. Watcher (if enabled in this process) reloads index on `.mcp.json` change.

#### rescan lifecycle

Identical to init lifecycle steps 2–8, but:

- Diffs against the existing in-memory index.
- Only re-embeds tools whose hash changed.
- Atomically rewrites `~/.mozart/index.json`.

#### shutdown

mozart uses `process.on('SIGTERM')` and `process.on('SIGINT')` to:

1. Stop the chokidar watcher.
2. Flush any pending log writes.
3. Exit cleanly with code 0.

No graceful disconnect from MCP servers is needed — discovery uses short-lived connections that are already closed by the time the server is running.

---

## 6. Repository structure

```
mcp-mozart/
├── src/
│   ├── core/
│   │   ├── discovery.ts          # scan .mcp.json, connect MCPs, extract tools
│   │   ├── capability-index.ts   # store/retrieve tool metadata + vectors
│   │   ├── embeddings.ts         # transformers.js wrapper (Xenova/all-MiniLM-L6-v2)
│   │   ├── recommender.ts        # cosine + top-k + threshold + reason attachment
│   │   ├── claudemd-parser.ts    # optional LLM-assisted routing-hint extraction (W2)
│   │   ├── augment.ts            # optional LLM augmentation of thin descriptions (W2)
│   │   ├── watcher.ts            # .mcp.json change detection (chokidar)
│   │   └── cache.ts              # disk cache + hash invalidation
│   ├── server/
│   │   ├── stdio.ts              # MCP stdio server (Claude Code default)
│   │   └── http.ts               # MCP HTTP server (Cursor/Cline/etc) — W2
│   ├── cli/
│   │   ├── index.ts              # commander entry
│   │   ├── init.ts               # mozart init
│   │   ├── status.ts             # mozart status
│   │   ├── rescan.ts             # mozart rescan
│   │   └── eval.ts               # mozart eval [--bootstrap] — W2
│   ├── eval/
│   │   ├── bootstrap.ts          # synth question generation (W2 opt-in)
│   │   ├── gold-set.ts           # store + load gold questions
│   │   └── score.ts              # routing accuracy metrics
│   ├── util/
│   │   ├── log.ts                # pino logger factory
│   │   ├── paths.ts              # path resolution helpers (~/.mozart, etc.)
│   │   ├── hash.ts               # sha256 wrapper
│   │   └── debounce.ts           # tiny debounce util for the watcher
│   ├── types.ts                  # shared types
│   └── index.ts                  # main entry / public API
├── tests/
│   ├── unit/
│   │   ├── core/
│   │   │   ├── discovery.test.ts
│   │   │   ├── capability-index.test.ts
│   │   │   ├── embeddings.test.ts        (stubbed embedder)
│   │   │   ├── recommender.test.ts
│   │   │   ├── watcher.test.ts
│   │   │   ├── cache.test.ts
│   │   │   ├── claudemd-parser.test.ts
│   │   │   └── augment.test.ts
│   │   ├── eval/
│   │   │   ├── bootstrap.test.ts
│   │   │   ├── gold-set.test.ts
│   │   │   └── score.test.ts
│   │   └── cli/
│   │       ├── init.test.ts
│   │       ├── status.test.ts
│   │       └── rescan.test.ts
│   ├── integration/
│   │   ├── end-to-end-recommend.test.ts  # real fake MCPs in-process, real embedder, full flow
│   │   ├── watcher-rescan.test.ts        # change .mcp.json, assert re-embed
│   │   └── stdio-server.test.ts          # MCP client calls mozart over stdio
│   ├── fixtures/
│   │   ├── mcp-configs/                  # sample .mcp.json variants
│   │   ├── claudemd/                     # sample CLAUDE.md files
│   │   └── fake-mcps/                    # in-process fake MCP server implementations
│   └── helpers/
│       ├── stub-embedder.ts              # deterministic fake embedder for unit tests
│       ├── tmp-dir.ts                    # `os.tmpdir()` per-test helper
│       └── fake-mcp.ts                   # spin up an in-process MCP server with mock tools
├── plugin/                               # Claude Code plugin packaging
│   ├── plugin.json
│   ├── .mcp.json                         # registers mozart as MCP
│   └── commands/
│       ├── mozart-init.md
│       ├── mozart-status.md
│       └── mozart-recommend.md
├── .github/
│   └── workflows/
│       └── ci.yml                        # lint + typecheck + test + coverage gate
├── .gitignore
├── .mcp.json.example
├── .prettierrc.json
├── eslint.config.js
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── LICENSE                               # MIT
├── README.md
└── MCP-MOZART-PLAN.md                    # this file
```

Modules **removed** vs the v1 plan: `fanout.ts` (no longer needed). RRF logic is documented in the appendix for reference but not implemented.

---

## 7. Dependency rationale

### Runtime dependencies

| Package | Version | Why mozart uses it |
|---|---|---|
| `@modelcontextprotocol/sdk` | `^1.0.0` | First-party MCP SDK from Anthropic. Provides `Client` (for discovery), `Server` (for our stdio server), and transports (`StdioClientTransport`, `StdioServerTransport`, `HttpServerTransport`). No alternatives; this is *the* MCP implementation in TypeScript. |
| `@xenova/transformers` | `^2.17.0` | Local transformer inference in pure JavaScript. Loads ONNX models, runs them via `onnxruntime-web`. Required for "no API key" guarantee. Alternatives considered: `onnxruntime-node` (more performant but harder install), Python sidecar (rejected — ruins single-binary distribution). |
| `chokidar` | `^4.0.0` | The standard cross-platform file watcher in Node. Handles macOS FSEvents, Linux inotify, Windows ReadDirectoryChangesW. Alternatives: `fs.watch` (unreliable across platforms), `node-watch` (smaller community). |
| `commander` | `^13.0.0` | CLI parser. Mature, widely used, supports nested subcommands cleanly. Alternatives: `yargs` (heavier), `cac` (smaller but less idiomatic), `meow` (too minimal for our subcommand structure). |
| `pino` | `^9.0.0` | Structured JSON logger. Fast, low overhead, supports redaction. Alternatives: `winston` (slower, less ergonomic), `bunyan` (older, less maintained), `console.log` (rejected — no log levels, no structured fields). |
| `zod` | `^3.23.0` | Runtime type validation for MCP responses, config files, and tool inputs. Alternatives: `valibot` (smaller but less ecosystem support), `io-ts` (heavier, less ergonomic), no validation (rejected — MCP server responses are untrusted input). |

### Optional runtime dependencies (lazy-loaded)

| Package | Loaded when | Purpose |
|---|---|---|
| `@anthropic-ai/sdk` | `ANTHROPIC_API_KEY` is set AND `mozart init --augment` or `mozart eval --bootstrap` runs | Calls Claude for thin-description augmentation (Phase 9) and CLAUDE.md routing-hint extraction (Phase 9) and gold-set bootstrap (Phase 10). |

Lazy-loading these keeps the no-key install path lean and avoids bundling a Claude SDK into the default distribution.

### Dev dependencies

| Package | Version | Purpose |
|---|---|---|
| `typescript` | `^5.6.0` | TS compiler, type checker |
| `tsx` | `^4.19.0` | Run TS files directly during dev |
| `vitest` | `^2.1.0` | Test runner |
| `@vitest/coverage-v8` | `^2.1.0` | Coverage collector using V8's built-in instrumentation |
| `@types/node` | `^22.0.0` | Node.js type definitions |
| `eslint` | `^9.0.0` | Linter (flat config) |
| `@typescript-eslint/parser` | `^8.0.0` | TS-aware ESLint parser |
| `@typescript-eslint/eslint-plugin` | `^8.0.0` | TS-specific lint rules |
| `prettier` | `^3.3.0` | Formatter |

### Embedding model

`Xenova/all-MiniLM-L6-v2` — covered in §4.4. Distributed as ONNX weights via the Hugging Face hub. Cached in `~/.mozart/models/` after first download.

---

## 8. Type system

These TypeScript types are the contract between modules. Any change to these types is a breaking change to the internal API.

### 8.1 Core types

```ts
/** A single tool exposed by an MCP server, after discovery + embedding. */
export interface ToolEntry {
  /** Absolute path to the .mcp.json (or .claude.json) where this server was found */
  configPath: string;

  /** The string key under `mcpServers` in that file, e.g. "git-memory" */
  serverKey: string;

  /** The tool's name as reported by tools/list */
  toolName: string;

  /** Free-text description from tools/list */
  description: string;

  /** Optional LLM-augmented description (Phase 9). When present, used for embedding. */
  augmentedDescription?: string;

  /** JSON Schema for the tool's input parameters */
  inputSchema: JSONSchema;

  /** sha256(description + JSON.stringify(inputSchema)) — used for cache invalidation */
  hash: string;

  /** L2-normalized 384-dim vector. Stored as base64 on disk; Float32Array in memory. */
  vector: Float32Array;
}

/** A single recommendation from the recommender. */
export interface Recommendation {
  /** serverKey from the matching ToolEntry */
  server: string;

  /** toolName from the matching ToolEntry */
  tool: string;

  /** Cosine similarity score, range [-1, 1], typically [0, 1] for normalized text vectors */
  score: number;

  /** Short human-readable explanation of why this tool was recommended */
  reason: string;
}

/** The response envelope returned by mozart_recommend. */
export interface RecommendResponse {
  query: string;
  recommendations: Recommendation[];
  meta: {
    indexed_tools: number;
    considered: number;
    above_threshold: number;
    threshold: number;
    embedding_ms: number;
    scoring_ms: number;
  };
}

/** A loaded MCP server config entry, post-parse. */
export interface MCPServerConfig {
  configPath: string;
  serverKey: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The result of a single discovery probe against one MCP server. */
export interface DiscoveryResult {
  server: MCPServerConfig;
  status: 'ok' | 'connect_failed' | 'list_failed' | 'self_excluded';
  tools: Array<{ name: string; description: string; inputSchema: JSONSchema }>;
  error?: string;
  durationMs: number;
}
```

### 8.2 Config types

```ts
/** Shape of ~/.mozart/config.json (all fields optional). */
export interface UserConfig {
  /** Override default cosine threshold (default 0.5) */
  threshold?: number;

  /** Override default top-k (default 3) */
  topK?: number;

  /** Additional config paths to scan beyond defaults */
  extraConfigPaths?: string[];

  /** When true, log full discovery details */
  verbose?: boolean;

  /** When true, fail rather than skip on discovery errors */
  strict?: boolean;
}

/** Shape of .mcp.json (subset mozart cares about). */
export interface MCPConfig {
  mcpServers: Record<string, {
    command: string;
    args?: string[];
    env?: Record<string, string>;
    /** mozart-specific: when true, this server is excluded from discovery */
    mozartExclude?: boolean;
  }>;
}
```

### 8.3 API types

```ts
/** Input for mozart_recommend. */
export interface RecommendInput {
  query: string;
  /** Optional override for top-k for this call */
  topK?: number;
  /** Optional override for threshold for this call */
  threshold?: number;
}
```

### 8.4 Test helper types

```ts
/** Used by tests to inject a deterministic fake embedder. */
export interface Embedder {
  embed(text: string): Promise<Float32Array>;
  embedBatch(texts: string[]): Promise<Float32Array[]>;
  dimensions: number;
}

/** Lets tests stub the model for fast unit tests. */
export type EmbedderFactory = () => Promise<Embedder>;
```

### 8.5 Error types

```ts
export class MozartError extends Error {
  constructor(message: string, public code: MozartErrorCode) {
    super(message);
    this.name = 'MozartError';
  }
}

export enum MozartErrorCode {
  CONFIG_NOT_FOUND = 'CONFIG_NOT_FOUND',
  CONFIG_INVALID = 'CONFIG_INVALID',
  DISCOVERY_FAILED = 'DISCOVERY_FAILED',
  EMBEDDING_FAILED = 'EMBEDDING_FAILED',
  INDEX_LOAD_FAILED = 'INDEX_LOAD_FAILED',
  INDEX_PERSIST_FAILED = 'INDEX_PERSIST_FAILED',
  MODEL_DOWNLOAD_FAILED = 'MODEL_DOWNLOAD_FAILED',
}
```

Error handling discipline: fatal CLI errors map to non-zero exit codes; recoverable errors are logged at `warn` level and the operation continues with degraded functionality.

---

## 9. Module specifications

This section gives a complete spec for each module: its responsibilities, its public interface, its expected behavior, its error cases, and its tests.

### 9.1 src/core/discovery.ts

**Responsibility.** Scan all configured `.mcp.json` paths, parse them, spawn each MCP server, call `tools/list`, and return a list of `DiscoveryResult` objects.

**Public interface.**

```ts
export async function discover(opts?: {
  configPaths?: string[];        // default: probe standard locations
  selfExcludeEnv?: string;       // default: "MOZART_SELF"
  perServerTimeoutMs?: number;   // default: 10000
  log?: Logger;                  // injected pino logger
}): Promise<DiscoveryResult[]>;

export function probeStandardConfigPaths(): string[];

export function parseMCPConfig(path: string): MCPServerConfig[];
```

**Behavior.**

1. If `opts.configPaths` is not provided, probe in order: `./.mcp.json`, `~/.claude.json` (parse `mcpServers` key only), `~/.mcp.json`. Skip non-existent paths silently.
2. For each server entry, spawn the `command` with `args` and `env`. If env contains `MOZART_SELF=1` (or whatever `selfExcludeEnv` is set to), record `status: 'self_excluded'` and skip.
3. Connect via `StdioClientTransport`. Wait up to `perServerTimeoutMs` for the connection.
4. Call `client.listTools()`. Capture name, description, inputSchema for each.
5. Disconnect immediately after.
6. Return the array of `DiscoveryResult` objects, including failed probes (status reflects what happened).

**Error cases.**

- `.mcp.json` doesn't exist → not an error, just no servers from that path.
- `.mcp.json` is malformed → throw `MozartError(CONFIG_INVALID)` with the file path.
- Server `command` is not executable → `status: 'connect_failed'`, `error` field populated.
- Server connects but `tools/list` throws → `status: 'list_failed'`.
- Server takes longer than `perServerTimeoutMs` → kill the child, `status: 'connect_failed'`, `error: 'timeout'`.

**Tests.** See §14.4.1 for enumerated test cases.

### 9.2 src/core/capability-index.ts

**Responsibility.** Hold all discovered tools in memory, reconcile against new discovery results, persist to and load from disk.

**Public interface.**

```ts
export class CapabilityIndex {
  constructor(opts?: { path?: string });          // default: ~/.mozart/index.json

  /** Replace the index with the contents of disk. Throws on corrupt JSON. */
  async load(): Promise<void>;

  /** Atomically write the in-memory index to disk. */
  async persist(): Promise<void>;

  /** Number of tools currently indexed. */
  size(): number;

  /** Iterate all entries. */
  entries(): IterableIterator<ToolEntry>;

  /**
   * Reconcile discovery results against current entries.
   * Returns the set of cache keys that need (re-)embedding.
   */
  reconcile(discoveryResults: DiscoveryResult[]): {
    added: ToolEntry[];        // partial entries — need vector
    changed: ToolEntry[];      // partial entries — need vector
    removed: string[];         // cache keys removed
    unchanged: number;
  };

  /** Add or replace a fully-formed ToolEntry (with vector). */
  upsert(entry: ToolEntry): void;

  /** Remove an entry by cache key. */
  delete(key: string): void;

  /** Cosine of `queryVector` against every entry, sorted descending. */
  rank(queryVector: Float32Array): Array<{ entry: ToolEntry; score: number }>;
}

/** Build the namespaced cache key for a tool. */
export function cacheKey(
  configPath: string,
  serverKey: string,
  toolName: string,
  hash: string
): string;
```

**Behavior.**

- `load()` reads the JSON file, validates with zod, base64-decodes vectors back to `Float32Array`. Bad file → throw `MozartError(INDEX_LOAD_FAILED)`.
- `persist()` writes to a temp file (`index.json.tmp`), renames atomically. Vectors are base64-encoded.
- `reconcile()` does a three-way diff using the cache key. Anything in the new discovery results not in the index is `added`; anything with a different `hash` is `changed`; anything in the index but not in discovery is `removed`.
- `rank()` computes dot products (since vectors are pre-normalized this equals cosine), returns sorted array.

**Tests.** See §14.4.2.

### 9.3 src/core/embeddings.ts

**Responsibility.** Wrap transformers.js, expose a clean `Embedder` interface. Lazy-load the model. Mean-pool and L2-normalize the model output.

**Public interface.**

```ts
/** Default factory: returns the real MiniLM-L6-v2 embedder. */
export const realEmbedder: EmbedderFactory;

/** For tests: returns a deterministic fake embedder. */
export function stubEmbedder(opts?: { dimensions?: number }): Embedder;
```

**Behavior.**

- First call to `embed()` triggers model download (if not cached) + warm-up. Subsequent calls use the loaded model.
- `embedBatch()` is more efficient than N individual `embed()` calls because the underlying ONNX runtime supports batching.
- All output vectors are mean-pooled across token embeddings, then L2-normalized so that dot-product equals cosine similarity.
- The stub embedder's output is `text → sha256(text) → Float32Array of size N` deterministically. This is **not** semantically meaningful — it's only for testing the wiring of upstream code.

**Error cases.**

- Network failure during model download → `MozartError(MODEL_DOWNLOAD_FAILED)` with retry suggestion.
- ONNX runtime error → wrap as `MozartError(EMBEDDING_FAILED)`.

**Tests.** See §14.4.3.

### 9.4 src/core/recommender.ts

**Responsibility.** Given a query string and a populated capability index, return the recommendation envelope.

**Public interface.**

```ts
export class Recommender {
  constructor(opts: {
    index: CapabilityIndex;
    embedder: Embedder;
    threshold?: number;     // default 0.5
    topK?: number;          // default 3
  });

  async recommend(input: RecommendInput): Promise<RecommendResponse>;

  /** Build the short reason string for a tool. */
  static reasonFor(entry: ToolEntry, score: number): string;
}
```

**Behavior.**

1. Embed `input.query` (record `embedding_ms`).
2. Call `index.rank(queryVector)` (record `scoring_ms`).
3. Take top `opts.topK` entries (default 3, overridable per-call via `input.topK`).
4. Filter by score ≥ `opts.threshold` (default 0.5, overridable per-call via `input.threshold`).
5. For each remaining entry, build a `Recommendation` with `reasonFor(entry, score)`.
6. Return the `RecommendResponse` envelope with full meta block.

**reason construction (v1).**

- If `entry.augmentedDescription` is present, use it.
- Otherwise use `entry.description`.
- Truncate to 200 characters at a word boundary.
- Strip newlines.

**Error cases.**

- Empty query → return empty recommendations with `meta.considered = index.size()`.
- Index is empty → return empty recommendations with `meta.indexed_tools = 0`.
- Embedder throws → propagate as `MozartError(EMBEDDING_FAILED)`.

**Tests.** See §14.4.4.

### 9.5 src/core/cache.ts

**Responsibility.** Generic disk-cache helpers used by the capability index and (eventually) the augmentation cache.

**Public interface.**

```ts
export async function readJsonAtomic<T>(path: string, schema: ZodType<T>): Promise<T | null>;

export async function writeJsonAtomic(path: string, data: unknown): Promise<void>;

export function ensureDir(path: string): Promise<void>;
```

**Behavior.**

- `readJsonAtomic`: reads the file, parses JSON, validates with zod schema. Returns `null` if file doesn't exist. Throws on corrupt JSON or schema mismatch (caller decides whether to rebuild).
- `writeJsonAtomic`: writes to `path + '.tmp'`, then `rename` (atomic on POSIX, atomic-ish on Windows).
- `ensureDir`: `mkdir -p` semantics.

**Tests.** See §14.4.5.

### 9.6 src/core/watcher.ts

**Responsibility.** Watch the configured `.mcp.json` paths for changes and trigger debounced rescans.

**Public interface.**

```ts
export interface WatcherHandle {
  close(): Promise<void>;
}

export function startWatcher(opts: {
  paths: string[];
  onChange: () => Promise<void>;
  debounceMs?: number;        // default 1000
}): WatcherHandle;
```

**Behavior.**

- Wraps `chokidar.watch(paths, { persistent: true, ignoreInitial: true })`.
- On any change/add/unlink event, schedule `onChange` after `debounceMs`. If another event arrives during the wait, reset the timer (trailing debounce, no leading).
- `onChange` errors are logged but don't crash the watcher.
- `close()` stops watching and awaits in-flight `onChange` (best effort).

**Tests.** See §14.4.6.

### 9.7 src/core/augment.ts (Weekend 2)

**Responsibility.** Optionally call Claude to expand thin tool descriptions before embedding.

**Public interface.**

```ts
export async function augmentThinDescriptions(
  entries: ToolEntry[],
  opts: { apiKey: string; model?: string; minLengthThreshold?: number }
): Promise<Map<string, string>>;  // cache key → augmented description
```

**Behavior.**

- Skips entries whose `description.length` is above `minLengthThreshold` (default 80 chars).
- Skips entries whose `augmentedDescription` is already present.
- Sends each thin description in a batch prompt asking Claude to write a richer description.
- Returns a map; caller is responsible for storing into the index and re-embedding.

**Error cases.**

- API key missing → throw immediately (caller should have checked).
- API call fails → log and skip, return whatever succeeded.

**Tests.** See §14.4.7.

### 9.8 src/core/claudemd-parser.ts (Weekend 2)

**Responsibility.** Parse CLAUDE.md files for routing hints and extract structured form.

**Public interface.**

```ts
export interface RoutingHint {
  toolName: string;
  purpose: string;
  whenToUse?: string;
  examples?: string[];
}

export async function parseClaudeMd(opts: {
  paths: string[];
  apiKey: string;
  model?: string;
}): Promise<RoutingHint[]>;
```

**Behavior.**

- Reads each path, concatenates, sends to Claude with an extraction prompt.
- Expects structured JSON back (validated with zod).
- Returns hints; caller folds them into the capability index.

**Tests.** See §14.4.8.

### 9.9 src/server/stdio.ts

**Responsibility.** The MCP stdio server entry point.

**Public interface.**

```ts
export async function startStdioServer(opts?: {
  index?: CapabilityIndex;
  embedderFactory?: EmbedderFactory;
  watcherEnabled?: boolean;
}): Promise<void>;
```

**Behavior.**

1. Construct (or accept) a `CapabilityIndex` and load it.
2. Construct (or accept) an `Embedder` (lazy load).
3. Construct a `Recommender`.
4. Create an MCP `Server` from `@modelcontextprotocol/sdk`.
5. Register the `mozart_recommend` tool with the input schema:
   ```json
   {
     "type": "object",
     "properties": {
       "query": { "type": "string", "description": "The user query to route" },
       "topK": { "type": "number", "minimum": 1, "maximum": 10 },
       "threshold": { "type": "number", "minimum": 0, "maximum": 1 }
     },
     "required": ["query"]
   }
   ```
6. Tool handler calls `recommender.recommend({...})` and returns the JSON-serialized `RecommendResponse`.
7. If `watcherEnabled`, start the watcher to reload the index on `.mcp.json` changes.
8. Connect to `StdioServerTransport` and serve until SIGINT/SIGTERM.

**Tests.** See §14.4.9.

### 9.10 src/server/http.ts (Weekend 2)

**Responsibility.** Same as stdio but over HTTP for non-Claude-Code clients.

**Public interface.**

```ts
export async function startHttpServer(opts: {
  port: number;
  host?: string;        // default '127.0.0.1'
  index?: CapabilityIndex;
  embedderFactory?: EmbedderFactory;
}): Promise<{ close: () => Promise<void> }>;
```

**Behavior.** Identical to stdio for the recommender path. Uses `HttpServerTransport` from the MCP SDK (or its successor SSE transport, whichever is the current recommended HTTP option).

**Tests.** See §14.4.10.

### 9.11 src/cli/init.ts

**Responsibility.** Implement `mozart init`.

**Public interface.**

```ts
export async function runInit(opts: {
  augment?: boolean;       // --augment flag
  configPath?: string;     // --config path
  verbose?: boolean;       // --verbose
}): Promise<void>;
```

**Behavior.**

1. Probe config paths (or use `--config` override).
2. Run discovery.
3. Print discovery summary.
4. Lazy-load embedder. Show progress bar during model download (via `tty-spinner` or similar).
5. Embed all discovered tools in batch.
6. If `--augment` and `ANTHROPIC_API_KEY` set, run augmentation, re-embed augmented entries.
7. Persist capability index.
8. Print final summary: `Indexed N tools across M servers in K seconds. Index at ~/.mozart/index.json.`
9. Exit code 0 on success; non-zero on fatal error.

### 9.12 src/cli/status.ts

**Responsibility.** Implement `mozart status`.

**Behavior.**

1. Load capability index (if it exists).
2. Print:
   - Whether the index exists, and if so its size and last-modified time.
   - List of MCP servers seen at last discovery, with tool counts per server.
   - Whether the embedding model is downloaded.
   - Path locations (`~/.mozart`, `./.mozart`).
3. Exit code 0 always (status is informational).

### 9.13 src/cli/rescan.ts

**Responsibility.** Implement `mozart rescan`.

**Behavior.**

1. Identical to `mozart init`'s discovery + embed steps.
2. Diffs against existing index, only re-embeds changed/new tools.
3. Prints summary of what changed.
4. Exit code 0 on success.

### 9.14 src/cli/eval.ts (Weekend 2)

**Responsibility.** Implement `mozart eval` and `mozart eval --bootstrap`.

**Behavior.**

- Without `--bootstrap`: load `./.mozart/gold.json`, replay each entry through the recommender, compute metrics:
  - `correct@1` — top-1 prediction matches the user's expected tool.
  - `correct@3` — expected tool is in top-3.
  - Mean reciprocal rank (MRR).
- With `--bootstrap`: load capability index, for each tool ask Claude to generate 3 representative queries, then walk the user through an interactive prompt to confirm/edit/reject each pair. Persist accepted pairs to gold set.

### 9.15 src/eval/bootstrap.ts (Weekend 2)

**Responsibility.** The Claude-side of bootstrap: generate questions per tool.

### 9.16 src/eval/gold-set.ts (Weekend 2)

**Responsibility.** Read/write `./.mozart/gold.json`.

### 9.17 src/eval/score.ts (Weekend 2)

**Responsibility.** Compute eval metrics.

---

## 10. Configuration reference

### Environment variables

| Variable | Type | Default | Effect |
|---|---|---|---|
| `MOZART_SELF` | bool (`1`/empty) | unset | When set in a server's env in `.mcp.json`, discovery skips that server. mozart sets this on its own server bootstrap to avoid recursion. |
| `MOZART_MCP_CONFIG` | path | unset | Override for the primary `.mcp.json` path. Useful for tests and unusual setups. |
| `MOZART_HOME` | path | `~/.mozart` | Override for the user-global state dir. |
| `MOZART_PROJECT_HOME` | path | `./.mozart` | Override for the per-project state dir. |
| `MOZART_THRESHOLD` | float | 0.5 | Override the cosine threshold globally. |
| `MOZART_TOP_K` | int | 3 | Override top-k globally. |
| `MOZART_VERBOSE` | bool | unset | Enable debug-level logging. |
| `MOZART_LOG_LEVEL` | string | `info` | pino log level: trace, debug, info, warn, error, fatal. |
| `ANTHROPIC_API_KEY` | string | unset | Enables Claude-powered features (augmentation, CLAUDE.md mining, eval bootstrap). |
| `ANTHROPIC_MODEL` | string | `claude-sonnet-4-6` | Model to use for Claude-powered features. |
| `MOZART_PER_SERVER_TIMEOUT_MS` | int | 10000 | Max wait per MCP server during discovery. |
| `MOZART_DEBOUNCE_MS` | int | 1000 | Watcher debounce window. |

### `~/.mozart/config.json` (optional)

```json
{
  "threshold": 0.6,
  "topK": 5,
  "extraConfigPaths": ["/some/path/to/.mcp.json"],
  "verbose": false,
  "strict": false
}
```

Env vars take precedence over this file.

### `.mcp.json` extensions mozart understands

```json
{
  "mcpServers": {
    "some-server": {
      "command": "...",
      "args": ["..."],
      "env": { "...": "..." },
      "mozartExclude": true
    }
  }
}
```

`mozartExclude: true` is mozart-specific and means "skip this server in discovery." Unknown to other MCP clients (which simply ignore the field).

---

## 11. CLI reference

### `mozart` (entry)

Prints help and version. With no subcommand, equivalent to `mozart --help`.

```
$ mozart --help
mcp-mozart 0.0.1 — recommender MCP server.

Usage:
  mozart <command> [options]

Commands:
  init [--augment] [--config <path>] [--verbose]   Discover MCPs and build the capability index.
  status                                            Print current state.
  rescan [--config <path>] [--verbose]             Re-run discovery, re-embed only changed tools.
  eval                                              Run gold-set evaluation, print metrics.
  eval --bootstrap                                  Interactively build the gold set.
  serve [--http <port>]                            Start the MCP server (default stdio).

Options:
  -h, --help        Show help
  -v, --version     Show version
```

### `mozart init`

Discovers MCP servers, embeds tool descriptions, persists the capability index.

Flags:
- `--augment` — also call Claude (requires `ANTHROPIC_API_KEY`) to expand thin tool descriptions before embedding.
- `--config <path>` — explicit `.mcp.json` path to use instead of probing standard locations.
- `--verbose` — debug-level logging.
- `--no-cache` — ignore existing index, fully rebuild.

Output:
```
$ mozart init
Probing config paths…
  ✓ ./.mcp.json (1 server)
  ✓ ~/.claude.json (3 servers)
  ✗ ~/.mcp.json (not found)

Discovering tools…
  mempalace: 28 tools (1.2s)
  serena: 21 tools (0.9s)
  claude-tokenstein: 11 tools (0.5s)

Loading embedding model… (cached)
Embedding 60 tools… done in 0.8s.

Persisted index to ~/.mozart/index.json.
✓ mozart ready. Run `mozart status` to inspect.
```

Exit codes: 0 on success; 1 on partial failure (some servers failed but others succeeded); 2 on total failure (no tools indexed).

### `mozart status`

Prints the current state of the installation.

```
$ mozart status
mcp-mozart 0.0.1
  user-global state:  ~/.mozart  (exists)
  per-project state:  ./.mozart  (exists)
  embedding model:    Xenova/all-MiniLM-L6-v2  (~25MB, downloaded)

Capability index:
  60 tools across 3 servers
  last refresh:       2026-05-03 02:41:18Z (3 minutes ago)

Servers:
  mempalace          (28 tools)  ~/.claude.json
  serena             (21 tools)  ~/.claude.json
  claude-tokenstein  (11 tools)  ~/.claude.json

API key:              ANTHROPIC_API_KEY not set (Claude features disabled)

Watcher:              not running (start `mozart serve` to enable)
```

Exit code: always 0.

### `mozart rescan`

Same flags as `init` minus `--augment` (use `init --augment` for that). Re-runs discovery, re-embeds only what changed.

```
$ mozart rescan
Discovering tools…
  ✓ mempalace: 28 tools (no changes)
  ✓ serena: 22 tools (1 added: search_code_block)
  ✓ claude-tokenstein: 11 tools (no changes)

Embedding 1 changed tool… done in 0.05s.
Persisted index to ~/.mozart/index.json.
✓ mozart updated.
```

Exit codes: same as `init`.

### `mozart eval`

```
$ mozart eval
Loaded ./.mozart/gold.json (24 entries).

Replaying queries…
  correct@1: 19/24  (79.2%)
  correct@3: 23/24  (95.8%)
  MRR:       0.86

Per-tool breakdown:
  mempalace_search:                  4/4 @1
  search_git_history:                3/3 @1
  ...

Misses:
  Q: "what files import auth?"
     Expected: serena.find_referencing_symbols
     Got:      serena.find_symbol  (score 0.71)
  Q: ...
```

Exit code: 0 on success regardless of metric values.

### `mozart eval --bootstrap`

Interactive flow that asks Claude to generate candidate questions per indexed tool, then walks the user through accepting/editing each.

### `mozart serve`

Starts the MCP server. Default: stdio. With `--http <port>`: HTTP on the given port.

```
$ mozart serve
mcp-mozart serving over stdio…
  index: 60 tools across 3 servers
  watcher: enabled (~/.claude.json, ./.mcp.json)
```

Note: `mozart serve` is generally not invoked manually; it's invoked by Claude Code (or another MCP client) per `.mcp.json` configuration.

---

## 12. JSON schemas / API contracts

### Tool schema for `mozart_recommend`

```json
{
  "name": "mozart_recommend",
  "description": "Given a query, return a ranked list of MCP tools that are most likely to answer it. Does not call those tools — only recommends.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": {
        "type": "string",
        "description": "The user query to route"
      },
      "topK": {
        "type": "integer",
        "minimum": 1,
        "maximum": 10,
        "description": "Number of recommendations to return (default 3)"
      },
      "threshold": {
        "type": "number",
        "minimum": 0,
        "maximum": 1,
        "description": "Minimum cosine similarity to consider (default 0.5)"
      }
    },
    "required": ["query"],
    "additionalProperties": false
  }
}
```

### Output JSON schema

```json
{
  "type": "object",
  "properties": {
    "query": { "type": "string" },
    "recommendations": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "server": { "type": "string" },
          "tool": { "type": "string" },
          "score": { "type": "number", "minimum": -1, "maximum": 1 },
          "reason": { "type": "string", "maxLength": 200 }
        },
        "required": ["server", "tool", "score", "reason"],
        "additionalProperties": false
      }
    },
    "meta": {
      "type": "object",
      "properties": {
        "indexed_tools": { "type": "integer" },
        "considered": { "type": "integer" },
        "above_threshold": { "type": "integer" },
        "threshold": { "type": "number" },
        "embedding_ms": { "type": "integer" },
        "scoring_ms": { "type": "integer" }
      },
      "required": ["indexed_tools", "considered", "above_threshold", "threshold", "embedding_ms", "scoring_ms"],
      "additionalProperties": false
    }
  },
  "required": ["query", "recommendations", "meta"],
  "additionalProperties": false
}
```

### Capability index file schema (~/.mozart/index.json)

```json
{
  "version": 1,
  "createdAt": "ISO8601",
  "updatedAt": "ISO8601",
  "embedder": {
    "name": "Xenova/all-MiniLM-L6-v2",
    "dimensions": 384
  },
  "entries": [
    {
      "configPath": "/abs/path/to/.mcp.json",
      "serverKey": "git-memory",
      "toolName": "search_git_history",
      "description": "...",
      "augmentedDescription": "...optional...",
      "inputSchema": { },
      "hash": "sha256-hex",
      "vector": "base64-encoded-Float32Array"
    }
  ]
}
```

### Gold set file schema (./.mozart/gold.json)

```json
{
  "version": 1,
  "createdAt": "ISO8601",
  "updatedAt": "ISO8601",
  "entries": [
    {
      "query": "what files import auth?",
      "expectedTools": [
        { "server": "serena", "tool": "find_referencing_symbols" }
      ],
      "addedAt": "ISO8601",
      "source": "bootstrap"
    }
  ]
}
```

---

## 13. Phased implementation

### 13.1 Weekend 1 — MVP (~24–30h, realistic)

| Phase | Scope | Est | Deliverable |
|---|---|---|---|
| 0 | Scaffold | 1.5h | `npm init`, tsconfig, vitest config with 70% gates, MIT LICENSE, .gitignore, README stub, lint+format |
| 1 | Discovery | 4h | Parse `.mcp.json` from project + user dirs, MCP client connects, `tools/list`, extract metadata, self-exclusion |
| 2 | Embedding + capability index | 4h | Wrap transformers.js, embed (`name + description`), persist `~/.mozart/index.json` keyed by namespaced hash |
| 3 | Recommender | 2h | Embed query, cosine vs all vectors, top-3 ≥ 0.5, attach reasons, return ranked list |
| 4 | MCP server (stdio) | 3h | Expose `mozart_recommend(query)` tool, end-to-end integration test |
| 5 | CLI scaffolding | 2h | `mozart init`, `mozart status`, `mozart rescan` |
| 6 | Watcher | 2h | chokidar on `.mcp.json`, debounced rescan, delta re-embed |
| 7 | Test polish to ≥70% | 4h | Realistic — coverage usually 3-4x feature-time |
| | **Total** | **22.5h** | (buffer 5–7h → 28–30h) |

#### Phase 0 — Scaffold (1.5h)

Sub-tasks:
- `npm init -y` then edit `package.json` to final shape
- Write `tsconfig.json` with strict mode + ES2022 + NodeNext modules
- Write `vitest.config.ts` with 70% coverage gates
- Write `eslint.config.js` (flat config) and `.prettierrc.json`
- Write `LICENSE` (MIT)
- Write `README.md` stub
- Write `.gitignore` (already done)
- Write `.mcp.json.example` (already done)
- `mkdir src/{core,server,cli,eval,util} tests/{unit,integration,fixtures,helpers}`
- Smoke `src/index.ts` exporting `VERSION` constant
- Smoke `tests/unit/smoke.test.ts` asserting VERSION
- `npm install`
- Verify: `npm run typecheck && npm run lint && npm run test:coverage`

Acceptance: `npm test` passes, coverage gate passes (1 file, 1 test), repo can be `git init`'d cleanly.

#### Phase 1 — Discovery (4h)

Sub-tasks:
- Implement `src/util/paths.ts` (`~/.mozart`, `./.mozart`, etc.)
- Implement `src/util/log.ts` (pino factory, redact secrets)
- Implement `src/util/hash.ts` (sha256 of strings)
- Implement `src/types.ts` per §8
- Implement `src/core/discovery.ts` per §9.1
- Write `tests/helpers/fake-mcp.ts` — in-process MCP server with configurable tools
- Write `tests/fixtures/mcp-configs/*.json` — well-formed, malformed, missing variants
- Implement `tests/unit/core/discovery.test.ts` per §14.4.1

Acceptance: discovery returns correct `DiscoveryResult` array against fake MCPs, all enumerated test cases pass.

#### Phase 2 — Embedding + capability index (4h)

Sub-tasks:
- Implement `src/core/embeddings.ts` per §9.3 (real + stub)
- Implement `src/core/cache.ts` per §9.5
- Implement `src/core/capability-index.ts` per §9.2
- Implement `tests/unit/core/embeddings.test.ts` per §14.4.3
- Implement `tests/unit/core/cache.test.ts` per §14.4.5
- Implement `tests/unit/core/capability-index.test.ts` per §14.4.2

Acceptance: capability index can be built, persisted, loaded, reconciled with new discovery results; vector base64 roundtrip is byte-exact.

#### Phase 3 — Recommender (2h)

Sub-tasks:
- Implement `src/core/recommender.ts` per §9.4
- Implement `tests/unit/core/recommender.test.ts` per §14.4.4

Acceptance: known query → known tool returned at top-1 with score ≥ threshold; below-threshold queries return empty; meta block populated.

#### Phase 4 — MCP server (stdio) (3h)

Sub-tasks:
- Implement `src/server/stdio.ts` per §9.9
- Implement `tests/integration/stdio-server.test.ts` per §14.5

Acceptance: spinning up mozart's stdio server in-process, calling `mozart_recommend` over MCP, getting back valid response envelope.

#### Phase 5 — CLI (2h)

Sub-tasks:
- Implement `src/cli/index.ts` (commander entry)
- Implement `src/cli/init.ts` per §9.11
- Implement `src/cli/status.ts` per §9.12
- Implement `src/cli/rescan.ts` per §9.13
- Implement `tests/unit/cli/*.test.ts` per §14.4.11

Acceptance: `mozart init` against fake MCPs produces a valid index file; `mozart status` prints expected output; `mozart rescan` only re-embeds changed tools.

#### Phase 6 — Watcher (2h)

Sub-tasks:
- Implement `src/util/debounce.ts`
- Implement `src/core/watcher.ts` per §9.6
- Implement `tests/unit/core/watcher.test.ts` per §14.4.6
- Implement `tests/integration/watcher-rescan.test.ts` per §14.5

Acceptance: writing to a watched `.mcp.json` triggers exactly one debounced rescan; multiple writes within debounce window collapse to one rescan; deleted entries are removed from the index.

#### Phase 7 — Test polish to ≥70% (4h)

Sub-tasks:
- Run `npm run test:coverage` and identify gaps.
- Add boundary-condition tests for any module under target.
- Add error-path tests (config not found, malformed JSON, etc.).
- Verify CI passes coverage gate.
- Update README with coverage badge (placeholder URL until CI is live).

Acceptance: aggregate ≥70% statement coverage, recommender + discovery + capability-index ≥80%; CI configured to fail on regression.

### 13.2 Weekend 2 — V1 polish (~12–15h)

| Phase | Scope | Est |
|---|---|---|
| 8 | LLM augmentation of thin descriptions (opt-in) | 2h |
| 9 | CLAUDE.md mining → routing hints into capability index | 3h |
| 10 | `mozart eval --bootstrap` — opt-in synthetic Q→tool gold set | 2h |
| 11 | `mozart eval` — replay gold set, report routing accuracy | 1h |
| 12 | HTTP server transport for non-Claude-Code MCP clients | 2h |
| 13 | Claude Code plugin packaging + slash commands | 1.5h |
| 14 | Documentation + first npm publish | 2h |

Phase-level sub-tasks for W2 are intentionally lighter; details surface during Phase 8 once we know what real CLAUDE.md files in the wild look like.

### 13.3 Buffer + risks per phase

Discovery (Phase 1) is the highest-variance phase because it touches the MCP SDK first time, child process spawning, and the messy reality of real `.mcp.json` files. Allocate the buffer here first.

Test polish (Phase 7) is the second-highest variance — coverage tools occasionally surprise with surprising un-covered branches in async code paths. Don't underestimate.

---

## 14. Testing strategy

Target: **≥70% aggregate statement coverage**, with the critical path (`recommender.ts`, `discovery.ts`, `capability-index.ts`) at ≥80%.

### 14.1 Tooling

- **Test runner:** `vitest`. Picked over Jest for speed and native ESM support.
- **Coverage:** `@vitest/coverage-v8`. Picked over `c8` and Istanbul for speed.
- **Assertions:** Vitest's built-in `expect`. No external assertion library.
- **Mocking:** Vitest's `vi.fn`, `vi.spyOn`, `vi.useFakeTimers`. Avoid mocking modules entirely; prefer dependency injection.
- **Fake MCP servers:** custom helper at `tests/helpers/fake-mcp.ts` using the real MCP SDK with `InMemoryTransport`.
- **Stub embedder:** custom helper at `tests/helpers/stub-embedder.ts` returning deterministic vectors.

### 14.2 Coverage targets

```ts
// vitest.config.ts
coverage: {
  provider: 'v8',
  reporter: ['text', 'html', 'json-summary'],
  include: ['src/**/*.ts'],
  exclude: [
    'src/index.ts',
    'src/cli/index.ts',
    'src/server/http.ts',
    'src/types.ts',
    '**/*.d.ts',
  ],
  thresholds: {
    lines: 70,
    branches: 65,
    functions: 70,
    statements: 70,
  },
}
```

### 14.3 Test fixtures catalog

`tests/fixtures/mcp-configs/`

- `valid-single.json` — 1 server, well-formed.
- `valid-multi.json` — 3 servers, well-formed.
- `valid-with-env.json` — 1 server with env vars.
- `valid-with-mozart-exclude.json` — 1 server with `mozartExclude: true`.
- `valid-with-mozart-self.json` — 1 server with `MOZART_SELF=1` env.
- `malformed-json.json` — broken JSON syntax.
- `wrong-shape.json` — valid JSON, wrong shape (missing `mcpServers`).
- `empty.json` — `{}`.
- `empty-mcp-servers.json` — `{"mcpServers": {}}`.
- `nonexistent-command.json` — server with a `command` that doesn't exist on PATH.

`tests/fixtures/claudemd/`

- `with-routing-table.md` — like the user's global CLAUDE.md, with a clear routing section.
- `freeform-no-routing.md` — prose only, no routing hints.
- `mixed.md` — some prose, some routing.
- `empty.md` — empty file.

`tests/fixtures/fake-mcps/`

- `simple-mcp.ts` — exports a function that creates an in-memory MCP server with N configurable tools.

### 14.4 Enumerated test cases per module

#### 14.4.1 discovery.test.ts (≥80% target)

1. **probe paths — file exists** — given `./.mcp.json` exists, returned paths include it.
2. **probe paths — file missing** — given path doesn't exist, returned paths exclude it without error.
3. **parse — valid single** — parses `valid-single.json` into one `MCPServerConfig`.
4. **parse — valid multi** — parses `valid-multi.json` into N configs.
5. **parse — malformed JSON** — throws `MozartError(CONFIG_INVALID)`.
6. **parse — wrong shape** — throws `MozartError(CONFIG_INVALID)`.
7. **parse — empty mcpServers** — returns `[]`, no error.
8. **discover — connects to fake MCP** — discovery returns 1 result with `status: 'ok'` and N tools.
9. **discover — multiple servers parallel** — discovery against 3 fake MCPs returns 3 results in (within tolerance) parallel time.
10. **discover — connect failure** — returns `status: 'connect_failed'`, `error` populated, `tools: []`.
11. **discover — list failure** — returns `status: 'list_failed'`.
12. **discover — timeout** — server that hangs, returns `status: 'connect_failed'`, `error: 'timeout'`.
13. **discover — self exclusion via env** — server with `MOZART_SELF=1` returns `status: 'self_excluded'`, `tools: []`.
14. **discover — mozartExclude config flag** — server with `mozartExclude: true` is skipped.
15. **discover — env vars passed to child** — child process receives the configured env vars.
16. **discover — disconnects after listing** — child process exits within timeout after discovery.

#### 14.4.2 capability-index.test.ts (≥80% target)

1. **constructor uses default path** — when path arg omitted, uses `~/.mozart/index.json` (verified with `MOZART_HOME` redirect to tmp).
2. **load — file missing** — `load()` succeeds with empty index.
3. **load — corrupt JSON** — throws `MozartError(INDEX_LOAD_FAILED)`.
4. **load — wrong shape** — throws `MozartError(INDEX_LOAD_FAILED)`.
5. **load — valid file** — populates entries with correct `Float32Array` reconstruction.
6. **persist — writes atomically** — observe `index.json.tmp` exists transiently, then `index.json` after rename.
7. **persist — vectors round-trip exactly** — base64-encode/decode preserves all float bits.
8. **size — counts entries** — accurate.
9. **entries — iterates all** — yields each entry once.
10. **reconcile — all new** — empty index, N discovery results → `added: N, removed: 0, unchanged: 0`.
11. **reconcile — all unchanged** — same hash → `unchanged: N`.
12. **reconcile — mix of changes** — 1 added + 1 changed + 1 removed + 1 unchanged.
13. **upsert — replaces existing** — same key replaces vector and metadata.
14. **delete — removes** — entry no longer in `entries()`.
15. **rank — perfect match top** — given a query vector identical to an entry vector, that entry ranks first with score ~1.0.
16. **rank — orthogonal scores zero** — orthogonal vectors score ~0.
17. **cacheKey — namespaces correctly** — same `serverKey + toolName + hash` from different `configPath` produces distinct keys.

#### 14.4.3 embeddings.test.ts (≥70% target)

1. **stub — deterministic** — same input produces same output across calls.
2. **stub — different inputs different outputs** — collision check on a small sample.
3. **stub — dimensions configurable** — request 384 → output is `Float32Array(384)`.
4. **stub — L2 normalized** — `Σ vᵢ² ≈ 1`.
5. **stub batch — matches sequential** — batch and per-call return identical vectors for identical inputs.
6. **real — model loads** — first call succeeds (cached after first run).
7. **real — output dimensions = 384** — single sanity check.
8. **real — L2 normalized** — `Σ vᵢ² ≈ 1`.
9. **real — semantic similarity sanity** — cos("how does X work") and cos("explain X") > cos("how does X work") and cos("delete X").

(Tests 6–9 only run in the integration suite; unit tests use the stub.)

#### 14.4.4 recommender.test.ts (≥90% target)

1. **empty index — empty recommendations** — no error, empty list.
2. **empty query — empty recommendations** — handled gracefully.
3. **single match above threshold** — exactly one tool whose vector matches → returned at top, score reflects similarity.
4. **multiple matches sorted descending** — three tools all > 0.5, returned in score-descending order.
5. **threshold filtering** — three tools, one < 0.5 → returned list excludes it.
6. **top-k cutoff** — five tools all > 0.5, default k=3 → only top 3 returned.
7. **per-call topK override** — request topK=5, get up to 5.
8. **per-call threshold override** — request threshold=0.7, lower-scoring entries dropped.
9. **all below threshold — empty list** — meta still populated.
10. **reason populated** — every recommendation has a non-empty reason ≤ 200 chars.
11. **reason uses augmented description when present** — entry with `augmentedDescription` uses that, not raw description.
12. **meta block correct** — `indexed_tools = N`, `considered = N`, `above_threshold = M`, `embedding_ms` and `scoring_ms` are non-negative integers.
13. **deterministic with stub embedder** — same query produces identical recommendations across calls.

#### 14.4.5 cache.test.ts (≥70% target)

1. **read — file missing → null** — no error.
2. **read — valid file → parsed object** — round-trip JSON.
3. **read — corrupt JSON → throws** — caller sees parse error.
4. **read — schema mismatch → throws** — zod validation fails clearly.
5. **write — atomic via tmp + rename** — no partial file visible.
6. **write — overwrites existing** — second write replaces first.
7. **ensureDir — creates missing** — no error.
8. **ensureDir — existing dir → no-op** — no error.

#### 14.4.6 watcher.test.ts (≥70% target)

1. **fires on file modify** — write to watched file triggers callback after debounce.
2. **fires on file create** — same.
3. **fires on file delete** — same.
4. **debounces multiple events** — 5 writes within 1s window → 1 callback.
5. **trailing fire** — last event in burst is honored after debounce timer expires.
6. **concurrent callbacks not allowed** — if `onChange` is in flight when next debounced fire arrives, the new call waits.
7. **close stops events** — after `close()`, further file changes don't trigger callbacks.
8. **errors in onChange don't crash watcher** — throw inside callback → next event still triggers callback.

#### 14.4.7 augment.test.ts (≥60% target, W2)

1. **skip when no API key** — throws or returns empty map.
2. **skip rich descriptions** — entries above length threshold not augmented.
3. **augments thin description** — entry below threshold gets a richer description.
4. **handles partial API failure** — 3 entries, 1 fails → returns 2 augmentations, no throw.

#### 14.4.8 claudemd-parser.test.ts (≥60% target, W2)

1. **skip when no API key** — throws or returns empty list.
2. **parses routing-table fixture** — extracts expected hints.
3. **freeform fixture returns empty** — graceful no-op.
4. **malformed LLM response — graceful skip** — caller sees empty list, no crash.

#### 14.4.9 stdio server tests (≥70% target)

1. **registers mozart_recommend tool** — `tools/list` returns it.
2. **handles valid call** — `tools/call mozart_recommend({query})` returns a valid envelope.
3. **handles missing query** — returns MCP error per spec.
4. **handles topK and threshold overrides** — applied correctly.
5. **server starts without index** — falls back to empty recommendations, doesn't crash.

#### 14.4.10 http server tests (W2)

(deferred; not part of W1 coverage)

#### 14.4.11 cli tests (≥60% target each)

For each of `init`, `status`, `rescan`:

1. **prints expected output** — snapshot or partial match.
2. **exit code on success** — 0.
3. **exit code on error** — non-zero, error message on stderr.
4. **respects flags** — e.g., `--config` overrides default probe paths.

### 14.5 Integration tests

Live against real fake MCPs and the real embedder.

#### `end-to-end-recommend.test.ts`

1. Create a tmp dir, write a valid `.mcp.json` pointing at three fake MCPs (each with distinct tool sets).
2. Run discovery against that config.
3. Build the capability index with the real embedder.
4. Call `recommender.recommend({query: "search git history"})`.
5. Assert: top-1 is the git-history-related fake tool with score > 0.5.

#### `watcher-rescan.test.ts`

1. Tmp dir with watched `.mcp.json`.
2. Start watcher with a no-op onChange initially.
3. Replace onChange with a counting handler.
4. Rapidly write to the file 5x in 500ms.
5. Wait 2s.
6. Assert: handler called exactly once.

#### `stdio-server.test.ts`

1. Start a mozart stdio server in a child process.
2. Connect an MCP client to it.
3. Call `tools/list`, assert `mozart_recommend` is present.
4. Call `tools/call mozart_recommend({query})`, assert valid response.
5. Disconnect cleanly.

### 14.6 CI workflow

`.github/workflows/ci.yml`:

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  test:
    runs-on: ubuntu-latest

    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: npm

      - name: Cache transformers.js model
        uses: actions/cache@v4
        with:
          path: ~/.cache/huggingface
          key: hf-cache-MiniLM-L6-v2

      - name: Install
        run: npm ci

      - name: Lint
        run: npm run lint

      - name: Typecheck
        run: npm run typecheck

      - name: Test with coverage
        run: npm run test:coverage

      - name: Upload coverage
        uses: actions/upload-artifact@v4
        with:
          name: coverage
          path: coverage/
```

The coverage gate is enforced by `vitest.config.ts` thresholds; CI fails if coverage drops below.

---

## 15. Performance budgets

| Operation | Target | Notes |
|---|---|---|
| `mozart init` cold (no model cached) | < 30s | Dominated by 25MB model download |
| `mozart init` warm (model cached) | < 5s | Dominated by per-server discovery (~1s × N servers) |
| `mozart rescan` (no changes) | < 2s | Discovery + diff, no embedding |
| `mozart rescan` (1 changed tool) | < 2.5s | Above + 1 embedding (~50ms) |
| Single `mozart_recommend` call | < 500ms end-to-end | Embedding ~50ms + cosine ~5ms + JSON serialize ~5ms + transport overhead |
| Server cold start (`mozart serve`) | < 2s | Load index (small) + register tool |
| Watcher rescan latency (file change → index updated) | < 3s | Debounce 1s + discovery ~1s + embed deltas |

If any of these regress in CI by more than 25%, investigate before merging.

---

## 16. Security posture

mozart is a local tool that reads files and spawns subprocesses on the user's machine. The threat model is limited but not trivial.

### Trust boundaries

- **Trusted:** `~/.mozart/`, `./.mozart/`, the user's own `.mcp.json` and `CLAUDE.md` files.
- **Untrusted:** the responses from MCP servers (mozart parses them with zod and only uses validated fields).
- **Untrusted:** Claude API responses during augmentation/CLAUDE.md mining (parsed with zod).

### What mozart does NOT do

- Does not call `tools/call` on any discovered MCP server. Only `tools/list`.
- Does not execute code from MCP server descriptions.
- Does not make outbound network calls except (a) the one-time model download from Hugging Face and (b) the optional Claude API calls when explicitly enabled.
- Does not write outside `~/.mozart/`, `./.mozart/`, and (when enabled) standard log paths.
- Does not phone home with telemetry. Ever.

### What mozart DOES that needs care

- Spawns subprocesses configured in `.mcp.json` as part of discovery. **The user is responsible for the contents of their `.mcp.json`**; mozart treats it as trusted input. We do not sandbox.
- Reads `~/.claude.json` to extract `mcpServers`. We never read or log other fields of that file (which can contain sensitive content like API keys, conversation IDs).
- If `ANTHROPIC_API_KEY` is set, sends tool descriptions and CLAUDE.md content to Claude. The user opted in by setting the env var. We log only structured outputs, never raw inputs.

### Logging redaction

pino is configured to redact common secret-shaped fields (`*_KEY`, `*_TOKEN`, `Authorization`) from all log records. CLAUDE.md content is never logged.

### Update policy

Dependencies are kept current via `npm audit` checks in CI. Security advisories are evaluated within 7 days of disclosure for runtime dependencies.

---

## 17. Failure modes catalog

| Scenario | What happens | User impact | Mitigation in plan |
|---|---|---|---|
| `.mcp.json` missing | Discovery returns empty | "no tools indexed" message | Document the standard probe paths in README + `mozart status` shows what was probed |
| `.mcp.json` malformed | `MozartError(CONFIG_INVALID)` thrown | `mozart init` exit code 2 with the file path | Tested |
| One MCP server fails to start | Logged, skipped, others continue | partial index | `mozart status` flags servers with status != ok |
| All MCP servers fail | Empty index | exit code 2 | Document in README; suggest `mozart status` to diagnose |
| Embedding model download fails | `MozartError(MODEL_DOWNLOAD_FAILED)` | exit code 2 with retry suggestion | Document offline pre-download in README |
| Index file corrupt | `MozartError(INDEX_LOAD_FAILED)` | exit code 2 with "delete and re-init" suggestion | Document |
| Disk full during persist | Atomic write fails, no partial state | exit code 2 | Atomic-write design |
| Watcher races with init | Index reload happens mid-init | Recommendations briefly empty during reload | Document; in practice, race window is < 1s |
| Tool description is empty string | Embedding still works (encodes empty) | low-quality recommendations | Phase 9 augmentation can fix |
| Tool description in non-English | MiniLM-L6-v2 is English-tuned; quality drops | Lower recommendation quality for those tools | Document; consider multilingual model in V2 |
| Two tools have identical descriptions | Both rank equally; no tiebreak | Either may appear top-1 | Document; user can disambiguate via overrides (V2) |
| MCP SDK version mismatch | Discovery may fail | Logged at warn | Pin SDK version range carefully |
| Recursive registration (mozart in its own .mcp.json without MOZART_SELF=1) | Discovery would loop | mozart hangs at init | Detect via env check; abort with clear error |
| User runs init twice concurrently | Both write to index.json | One wins, atomic-write keeps file consistent | Document — recommend single-process |

---

## 18. Logging strategy

mozart uses pino for structured JSON logs.

### Log levels

- **fatal:** unrecoverable, process exits.
- **error:** operation failed, but mozart continues (e.g. one MCP server failed to discover).
- **warn:** unexpected but handled (e.g. tool description is empty, augmentation skipped).
- **info:** lifecycle events (discovery start, init complete, server started).
- **debug:** per-operation detail (each tool embedded, each recommendation served).
- **trace:** per-call wire-level data (full JSON-RPC exchanges).

Default level: `info`. Override with `MOZART_LOG_LEVEL` or `--verbose` (which sets level to `debug`).

### Structured fields

Every log record includes:

- `module` — the source module (e.g. `discovery`, `recommender`).
- `phase` — `init` / `serve` / `rescan` / `eval`.
- `correlationId` — UUID per top-level operation.

Discovery records additionally include `serverKey`, `configPath`, `durationMs`.

### Redaction

```ts
pino({
  redact: {
    paths: [
      'env.ANTHROPIC_API_KEY',
      'env.*_KEY',
      'env.*_TOKEN',
      'env.Authorization',
      '*.password',
    ],
    censor: '[redacted]',
  },
});
```

### Output

- CLI mode: human-readable pretty output via `pino-pretty` to stderr.
- Server mode: structured JSON to stderr (so it doesn't interfere with stdio MCP traffic on stdout).
- `~/.mozart/logs/` is reserved for opt-in file logging in V2.

---

## 19. Comparison to alternative designs

### vs. fan-out + RRF merge router

A "true" router would call each top-k tool, get results, and merge them via Reciprocal Rank Fusion. mozart rejected this because:

- Different MCP tools take different parameters; you can't fan out a single `query` string to all of them without an LLM call to construct each tool's parameters.
- Even if all tools had `{query}` schemas, the result *shapes* differ (some return strings, some return JSON arrays of items, some return blobs). RRF requires comparable rankings, which most MCP results don't provide.
- An honest mistake would silently degrade quality. A recommender exposes the routing decision to the consumer LLM and lets it adapt.

### vs. classifier-based router (LLM call per query)

Some routers send the query to a small LLM and ask "which tool should I use?" — Anthropic's tool-use feature can technically do this. mozart rejected this because:

- It adds an LLM call per query, breaking the cost guarantee.
- It adds 500ms+ latency.
- The consumer (Claude Code) is itself an LLM that already has full context; asking another LLM is wasteful.

### vs. rule-based router

Some users hand-write routing rules ("if query contains 'commit' → use git-memory"). mozart rejected this as the *primary* mechanism (V1 doesn't ship it):

- Rules are brittle.
- Rules require maintenance as MCPs change.
- The whole point of mozart is to auto-configure.

That said, V2 may add an `overrides.json` mechanism where the user can pin specific patterns to specific tools, complementing the embedding-based ranking.

### vs. RAG-over-tool-descriptions

Treating tool descriptions as documents in a RAG corpus is conceptually identical to what mozart does. The only difference: mozart returns tool *identifiers* (server + tool name), not document text. RAG implementations typically return text to feed back to an LLM — mozart returns metadata for the consumer LLM to act on.

### vs. doing nothing (let the LLM choose)

The current state-of-the-art for many users: every MCP tool is exposed to the LLM, and the LLM picks. This works for small N but degrades as N grows because:

- Tool selection becomes ambiguous when many tools have similar descriptions.
- The LLM's context fills up with tool definitions before any user content arrives.
- The LLM has no way to *learn* which tools work better without user feedback.

mozart compresses N tool definitions into one `mozart_recommend` tool plus a per-query recommendation. The consumer's prompt becomes much smaller.

---

## 20. Per-MCP-vendor compatibility notes

These are observations from the user's existing MCP environment that inform mozart's defaults.

### mempalace

- Many tools, descriptive names. Embedding quality high without augmentation.
- Some tool descriptions reference the "MemPalace" concept assuming the reader knows what it means. CLAUDE.md mining can help here.
- Tools split between read (search, get) and write (kg_add, diary_write). mozart treats them all equally; consumer LLM should know not to ask mozart for write recommendations.

### serena

- LSP-driven, mostly imperative names (`find_symbol`, `rename_symbol`). Embedding quality high.
- Tool descriptions are concise; augmentation rarely needed.
- The `initial_instructions` tool is a setup-time call, not a routing target. It will rank low on real queries — not a problem in practice.

### claude-tokenstein

- Very short tool names (`tokenstein-top`, `tokenstein-hourly`). Description-only embedding.
- Many tools share the "token usage" semantic space; cosine threshold may need tuning to avoid recommending the wrong one. Eval gold set will help.

### git-memory (when registered)

- Excellent semantic descriptions. Embedding quality high.
- Highly specific to commits; queries about *current* code shouldn't route here.

### GitNexus (when registered)

- Tool names and descriptions reference "graph" / "symbols" / "impact". Strong signal for code structure queries.
- Multiple commands expose similar functionality (CLI vs MCP). mozart only sees the MCP-exposed tools.

### claude.ai integrations (Gmail, Drive, Calendar)

- Currently disabled (need auth). mozart's discovery skips servers it can't connect to.

---

## 21. Development tools — what's available, when to use it

The following MCP tools and skills are auto-loaded in any Claude Code session targeting this project (verified via `claude mcp list` on 2026-05-03). Use them throughout development.

### Auto-loaded MCP servers

| Tool | Status | Type | Use during development for |
|---|---|---|---|
| **mempalace** | Connected (plugin) | Conversation memory | Capture cross-session decisions about mozart's design (e.g., "why we chose recommender over fanout"). Save *before* compaction. Search prior decisions when picking back up. |
| **claude-tokenstein** | Connected (plugin) | Token-usage telemetry | Monitor cost burn during dev — especially Phase 7 (test coverage runs cost real $) and Phase 8 (LLM augmentation testing). Use `/tokenstein-today` periodically. |
| **serena** | Connected | LSP-based code intelligence | Symbol navigation, rename, find-references when refactoring. Especially valuable in Phases 1–6 (large surface, many cross-module touches). Call `mcp__serena__initial_instructions` once at start of any coding session. |
| **caveman** (output style) | Plugin | Token-saving output mode | Toggle `/caveman` for long terse back-and-forth (build loops, status checks). Per global CLAUDE.md hard boundaries: NEVER apply caveman to commit messages, plan/doc files, or memory writes. |

### Skills present but NOT registered as MCP servers

Per `claude mcp list`, neither GitNexus nor git-memory are currently registered as MCP servers — only their **skills** are present in `~/.claude/skills/`. The global CLAUDE.md is stale on this. Implication for mozart development:

- **GitNexus** — would be valuable during Phases 1–6 for "what calls X" queries before refactoring. Currently skill-driven only. To re-enable as MCP: register via `gitnexus-claude-plugin/` from `/Users/gunesbizim/Desktop/projects/GitNexus/`.
- **git-memory** — only useful AFTER mcp-mozart accumulates commits. Index after Phase 4 (~once 10+ commits exist). Skip until then.

### When to invoke which tool, by phase

| Phase | Primary tool | Why |
|---|---|---|
| 0 (scaffold) | None special | Plain `Bash`, `Write`, `Read` |
| 1 (discovery) | **serena** | Once first symbols exist, use `find_symbol`/`find_referencing_symbols` before refactoring. **mempalace** to record discovery-API design notes for future ref. |
| 2 (capability index + embeddings) | **serena** | Cross-module dataflow check (does the cache key flow correctly through index → recommender?) |
| 3 (recommender) | **serena**, **mempalace** | Record final cosine-threshold rationale in mempalace (won't be obvious from code alone) |
| 4 (MCP stdio server) | **serena** | Critical phase — wiring MCP SDK to recommender. Use serena to validate type flow end-to-end. |
| 5 (CLI) | None special | CLI surface is shallow |
| 6 (watcher) | **serena** | Confirm watcher doesn't keep stale references to removed tools |
| 7 (coverage to ≥70%) | **claude-tokenstein** | Coverage runs are expensive — track cost with `/tokenstein-session`. Re-run only changed test files when possible. |
| 8–11 (W2) | **mempalace** + **claude-tokenstein** | LLM augmentation costs $; memorialize tuning decisions |

### Project-level config

- `.mcp.json` is **gitignored** — it can contain user-specific paths. A safe `.mcp.json.example` is committed.
- After Phase 4 ships an MCP stdio server, register mozart on itself in local `.mcp.json` for dogfooding (entry shown in `.mcp.json.example`). Set `MOZART_SELF=1` env so discovery skips it.
- `.mempalace/`, `.serena/`, `.mozart/` all gitignored — per-developer state.

### Self-dogfood milestone (post-Phase 4)

Once `mozart_recommend` is callable via stdio:
1. Add mozart to local `.mcp.json`.
2. In a fresh Claude Code session in the mcp-mozart project, ask "what does the cache key namespacing avoid?".
3. mozart should recommend `serena.find_symbol("CapabilityIndex")` or `mempalace.search("cache key namespacing")` — whichever the embedding ranks higher.
4. If recommendations are wrong, this is your first eval signal — fold the question into Phase 10's gold set.

This is the ouroboros loop the codename was reaching for: mozart routes queries about itself to itself.

---

## 22. Definition of done

### MVP — end of Weekend 1

- [ ] `npm install -g mcp-mozart` works (after first npm publish, but local linkable for testing).
- [ ] `mozart init` discovers all MCPs in current project's `.mcp.json` + user-global, embeds tools, persists index.
- [ ] `mozart status` prints registered MCPs and tool counts.
- [ ] `mozart rescan` re-runs discovery and only re-embeds changed tools.
- [ ] Adding mozart to `.mcp.json` and calling `mozart_recommend("question")` from another MCP client returns ranked recommendations with reasons.
- [ ] `chokidar` watcher triggers rescan on `.mcp.json` change.
- [ ] Test suite passes with **≥70% statement coverage**, recommender + discovery + capability-index at ≥80%.
- [ ] CI workflow runs lint + typecheck + test + coverage gate on PR and main.
- [ ] README documents install, init, recommend flow.

### V1 — end of Weekend 2

- [x] All MVP +
- [x] Optional LLM augmentation of thin descriptions (`mozart init --augment`).
- [x] Optional CLAUDE.md mining for routing hints (re-embeds affected entries).
- [x] `mozart eval --bootstrap` interactively builds gold set.
- [x] `mozart eval` reports routing accuracy.
- [ ] **HTTP transport for non-Claude-Code clients — deferred to V1.1.** stdio works; HTTP is plumbing on top of MCP SDK's `streamableHttp` transport. Not blocking Claude Code use.
- [x] Claude Code plugin packaging — `plugin/plugin.json` and slash commands `/mozart-init`, `/mozart-status`, `/mozart-recommend`.
- [ ] First npm publish under MIT — requires `npm publish` invocation; left to repo owner.

---

## 23. Roadmap (V2 and beyond)

V2 features that are deliberately out of scope for V1:

- **Routing overrides.** `./.mozart/overrides.json` lets users hand-pin queries-matching-pattern → tool.
- **Multilingual embedding model.** For users whose tool descriptions are not English.
- **Threshold tuning from gold set.** `mozart eval --tune` analyzes the gold set and suggests an optimal threshold per installation.
- **Recommendation diversity.** Penalize recommending two near-duplicate tools in the same response.
- **Per-tool deprecation flags.** Recommend deprecated tools with a warning.
- **Fan-out mode (opt-in).** For tools whose `inputSchema` accepts only `{query: string}`, allow opt-in fan-out + RRF for users who explicitly want it.
- **Web UI.** A local web UI for browsing the capability index, manually editing routing hints, and inspecting recommendations.
- **Telemetry (opt-in only).** Anonymized routing stats fed back to a community-shared embedding tuning dataset.
- **Cross-session learning.** Track which recommendations the consumer actually invoked, fold that signal back into the ranking (boost / demote per-tool).
- **Plugin marketplace integration.** Surface mozart-compatible MCP servers from the Claude Code plugin marketplace.
- **GraphRAG-style retrieval.** Build a knowledge graph of tools-and-their-relationships (e.g., this tool returns input compatible with that tool) to recommend *workflows*, not just single tools.
- **Streaming response.** Stream recommendations as they're ranked, so clients can begin acting on the top-1 before the full top-k is computed.

---

## 24. Appendices

### 24.1 Cosine similarity math

For two L2-normalized vectors `a` and `b` of dimension `d`:

```
cos(a, b) = (a · b) / (|a| × |b|)
```

When `|a| = |b| = 1` (which mozart enforces), the denominator is 1, so:

```
cos(a, b) = a · b = Σᵢ aᵢ × bᵢ
```

L2 normalization: `vᵢ' = vᵢ / sqrt(Σᵢ vᵢ²)`. This makes the vector unit length.

Edge cases:
- Zero vector: `|v| = 0`, normalization undefined. mozart guards against this by checking norm before division and treating zero vectors as "no match" (score 0).
- Negative scores: possible with cosine in principle. For text embeddings normalized after mean-pooling, scores are typically in [0, 1]. mozart still preserves the range [-1, 1] in case future embedding models produce negative similarities.

### 24.2 RRF formula (reference only — not used in v1)

Reciprocal Rank Fusion combines multiple ranked result lists into a single ranking:

```
RRF_score(d) = Σ_lists 1 / (k + rank(d, list))
```

where `rank(d, list)` is `d`'s position in `list` (1-indexed), and `k` is a smoothing constant (typically 60).

mozart does not use RRF in V1 because it does not produce multiple result lists to merge — it produces a single ranked list of tool recommendations. RRF is documented here for the V2 fan-out mode if it is ever shipped.

### 24.3 Release checklist (V1 npm publish)

1. Bump `package.json` `version` per semver.
2. Update `README.md` if any user-visible behavior changed.
3. Run `npm run typecheck && npm run lint && npm run test:coverage`. All must pass.
4. Run `npm run build`. Inspect `dist/`.
5. Verify `package.json` `files` field includes the right paths.
6. `npm pack --dry-run` to inspect the tarball.
7. Tag the release: `git tag v0.X.Y && git push --tags`.
8. `npm publish --access public`.
9. Verify install: `npm install -g mcp-mozart@0.X.Y` in a clean environment, run `mozart --version`.
10. Open a GitHub release with the changelog.

### 24.4 Open questions deferred to V2

- Should mozart support multi-tenant deployments where one mozart instance routes for multiple users with different tool sets? V1: no, single-user only.
- Should mozart's recommendations be cacheable? (Same query in a short window → same result.) V1: no, embedding is fast enough that caching is premature optimization.
- Should mozart distinguish read vs write tools and refuse to recommend writes by default? V1: no, the consumer LLM is responsible for that distinction.
- Should mozart support remote model inference (e.g. via Ollama) for users who already have a local LLM stack? V1: no, transformers.js is sufficient.
- Should `mozart init` preflight a connectivity check to Hugging Face before doing anything else? V1: no, lazy load is fine and the failure mode is clear.

### 24.5 Naming rationale

**mozart.** Conductor of an orchestra of MCPs. The conductor doesn't play any instrument; they decide who plays when. mozart doesn't call any tool; it decides which tool the consumer should call. The metaphor is exact.

The `mcp-` npm prefix signals the protocol family; standalone `mozart` is the install name once installed (`npm install -g mcp-mozart` → `mozart` binary).

Earlier candidates considered and rejected:
- `mcp-router` — generic, doesn't capture the recommender (vs. router) distinction.
- `mux` — too short, namespace clashes likely.
- `compass` — already used in the npm registry.
- `dispatch` — overloaded across many domains.
- `ouroboros` — referenced the self-routing dogfood loop, but obscure name; harder to remember.

`mozart` won on memorability + metaphor exactness.

### 24.6 Why a separate plan file lives in the repo

Many projects keep planning artifacts in PRs or external docs. mozart's plan file is checked into the repo because:

- It serves as durable design documentation — anyone reading the source can find the why behind it.
- It lets the implementation phases reference §-numbered sections precisely.
- It makes the project legible to first-time contributors.

The plan is updated as decisions evolve. Sections marked "(W2)" are deferred to Weekend 2 and are intentionally underspecified until that work is reached — guessing too far ahead produces rotting docs.

### 24.7 Why not Python

The user's existing tools include Python-based MCPs (mempalace runs in Python). mozart could have been written in Python too. We chose Node for these reasons:

- The MCP TypeScript SDK is the most mature and most-tested implementation.
- transformers.js makes pure-JS embedding feasible without a Python sidecar.
- Single-binary distribution via npm is cleaner than pip + venv coordination.
- The user is already comfortable with Node tooling.
- Claude Code itself is Node — co-locating distribution simplifies the plugin packaging story.

---

End of plan. This document is the source of truth; if reality and the plan disagree, fix one or the other before continuing.
