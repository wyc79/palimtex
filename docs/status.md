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
| M1 / T1.5–T1.9: Anchors/comments/revisions/batches, asset WAL, staging sessions, history/verifier, full CLI | next | Starts at T1.5 (`m1/t1.5-*`) |
| M2: VS Code Extension + ProseMirror Document View + Suggesting mode | not started | — |
| M3: PDF.js View, SyncTeX uncertainty anchoring & Unified Sidebar | not started | — |
| M4: Companion Skill (`palimtex-review`) via `wyc79/skill-skill` | not started | — |
| M5: Hardening, performance verification, packaging & 28-step demo | not started | — |

## Last Verified

- **Date:** 2026-11-29
- **Check:** `npm run check` (`tsc -p tsconfig.json`, `eslint .`, `prettier --check .`, `vitest run`) — **5 test files, 24 tests passing**.
