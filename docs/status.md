# PalimTeX Project Status

Live milestone and task tracker referenced by [AGENTS.md](../AGENTS.md) and [docs/plans/mvp-plan.md](plans/mvp-plan.md).

## Current Status

| Phase / Task | Status | Where / Notes |
|---|---|---|
| Phase 0: Research, architecture & MVP plan decisions | done | [docs/plans/mvp-plan.md](plans/mvp-plan.md) |
| M1 / T1.1: Monorepo scaffold (`@palimtex/core`, `@palimtex/cli`) | done | `package.json`, `packages/core/`, `packages/cli/` |
| M1 / T1.1b: Standardized LaTeX fixtures (`basic-paper`, `cjk-paper`, `malformed`) | done | `tests/fixtures/` (`basic-paper` compiles via `latexmk`) |
| M1 / T1.2: Project discovery & `.tex` `\input` graph | done | `packages/core/src/project/index.ts` |
| M1 / T1.3: Hash-chained JSONL event log, advisory lock & projector | done | `packages/core/src/events/index.ts` |
| M1 / T1.4: Lossless block partitioner, inline tokenizer & `SourceOp` | done | `packages/core/src/source/` |
| M1 / T1.5: Anchors, comments, revisions, batches, reducers & conflict/group logic | done | `packages/core/src/anchors/`, `packages/core/src/revisions/` |
| M1 / T1.6: Asset staging, WAL transactions (`tx-journal.json`) & crash recovery | done | `packages/core/src/transactions/index.ts` |
| M1 / T1.7: Isolated agent staging sessions (`start`/`status`/`capture`/`discard`) | done | `packages/core/src/sessions/index.ts` |
| M1 / T1.8: Historical retrieval, progressive context & deterministic verifier | done | `packages/core/src/history/`, `packages/core/src/verify/` |
| M1 / T1.9: Full `palimtex` CLI & existing-paper transfer quickstart | done | `packages/cli/src/index.ts`, [docs/quickstart-m1.md](quickstart-m1.md) |
| M2 / T2.1: Extension host, buffer sync, event tailer & webview protocol | done | `packages/extension/`, `packages/webview-doc/src/protocol.ts` |
| M2 / T2.2: ProseMirror schema, lossless projection & structural decorations | done | `packages/webview-doc/src/{schema,projection,structural-decorations}.ts` |
| M2 / T2.3: Native Editing mode, atomic macro protection, IME guard & undo/redo | done | `packages/webview-doc/src/{editing,webview}.ts`, `@palimtex/core/browser` |
| M2 / T2.4–T2.6: Suggesting mode coalescing, figure cards, popover & inline controls | next | Starts at T2.4 (`m2/t2.4-*`) |
| M3: PDF.js View, SyncTeX uncertainty anchoring & Unified Sidebar | not started | — |
| M4: Companion Skill (`palimtex-review`) via `wyc79/skill-skill` | not started | — |
| M5: Hardening, performance verification, packaging & 28-step demo | not started | — |

## Last Verified

- **Date:** 2026-11-29
- **Check:** `npm run check` (`tsc -p tsconfig.json`, `eslint .`, `prettier --check .`, `vitest run`) — **13 test files, 51 tests passing**; `npm run build` clean (`extension.cjs` 90K, `webview-doc.js` 1.0M).
