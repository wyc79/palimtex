# Explicit Project Initialization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make VS Code extension activation side-effect-free while offering explicit and first-PalimTeX-open initialization.

**Architecture:** A pure extension helper detects and initializes PalimTeX stores and coordinates an injected consent prompt. The extension host and PDF manager route all stateful entry points through one gate, while declined custom views render a setup-required page without attaching stateful handlers.

**Tech Stack:** TypeScript 6, VS Code Extension API, Node.js 20+, Vitest, npm workspaces, esbuild

**Spec:** `docs/superpowers/specs/2026-11-30-explicit-project-initialization-design.md`

## Global Constraints

- Extension installation and passive activation must not write to the workspace.
- Only `@palimtex/core`'s `initProject` may create the PalimTeX store.
- Existing initialized projects must continue without prompting.
- Decline, dismissal, and initialization errors must leave an uninitialized workspace unchanged.
- Relative TypeScript imports must use `.js` extensions.
- Implementation and tests must work on Windows without shell-dependent path handling.

## Review Focus

- A workspace containing `.tex` files activates the extension without creating `palimtex/`; Task 2 pins activation behavior.
- A nested document resolves to an existing initialized ancestor and does not prompt; Task 1 pins config detection and Task 2 exercises the shared gate.
- Declining or dismissing first-open initialization creates no directories; Task 1 pins both outcomes.
- Direct custom-editor opening of a PDF cannot bypass initialization consent; Task 2 pins the PDF callback integration.
- Repeated simultaneous entry points do not show duplicate prompts or race initialization; Task 1 pins in-flight prompt coalescing.

---

### Task 1: Initialization coordinator

**Files:**
- Create: `packages/extension/src/project-initialization.ts`
- Create: `packages/extension/test/project-initialization.test.ts`

**Interfaces:**
- Consumes: `initProject(root, { rootTex, historyMode })` and `discoverRootTex(root)` from `@palimtex/core`.
- Produces: `hasPalimtexConfig(projectRoot: string): boolean`, `initializeExtensionProject(projectRoot: string, historyMode: HistoryMode): InitProjectResult`, and `ProjectInitializationGate.ensure(projectRoot: string, requestConsent: () => Promise<'initialize' | 'not-now' | undefined>): Promise<boolean>`.

- [ ] **Step 1: Write failing coordinator tests**

Add tests asserting: an existing config returns `true` without prompting; initialize consent creates `palimtex/config.json` only below the supplied root with the requested history mode; `not-now` and `undefined` return `false` without creating `palimtex/`; a discovery failure falls back to `main.tex`; and concurrent `ensure` calls for one root share one prompt.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npx vitest run packages/extension/test/project-initialization.test.ts`

Expected: FAIL because `../src/project-initialization.js` does not exist.

- [ ] **Step 3: Implement the coordinator**

Implement the three exported interfaces. Normalize keys with `path.resolve`, detect only `palimtex/config.json`, call `initProject` only after the `initialize` decision, and clear the per-root in-flight promise after completion.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `npx vitest run packages/extension/test/project-initialization.test.ts`

Expected: all coordinator tests pass.

- [ ] **Step 5: Commit Task 1**

Commit: `feat(extension): add project initialization gate`

### Task 2: Extension surfaces, documentation, and packaging

**Files:**
- Modify: `packages/extension/src/extension.ts`
- Modify: `packages/extension/src/pdf-view.ts`
- Modify: `packages/extension/package.json`
- Modify: `packages/extension/test/host.test.ts`
- Modify: `docs/status.md`
- Modify: `docs/plans/mvp-plan.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: `ProjectInitializationGate.ensure`, `hasPalimtexConfig`, and `initializeExtensionProject` from Task 1.
- Produces: command `palimtex.initializeProject`; shared prompt gate used by Document View, PDF View, rendering, verification, review-round, annotation, and sidebar PDF callbacks; setup-required custom-view HTML.

- [ ] **Step 1: Write failing extension integration tests**

Extend manifest/host tests to assert the initialization command contribution, the absence of `workspaceContains:**/*.tex`, and host source behavior that activation does not call initialization while custom editor and PDF manager wiring use the shared gate.

- [ ] **Step 2: Run the focused extension tests and verify RED**

Run: `npx vitest run packages/extension/test/host.test.ts packages/extension/test/project-initialization.test.ts`

Expected: FAIL on missing command/gate integration and the still-present activation event.

- [ ] **Step 3: Wire explicit initialization and first-open consent**

Remove activation-time `ensureWorkspaceHistoryStore` and recovery. Register `palimtex.initializeProject`, create one gate with the VS Code modal prompt, guard stateful commands, and render setup-required HTML on declined Document/PDF custom views. Do not attach handlers or run recovery until the gate returns `true`.

- [ ] **Step 4: Document user-facing initialization**

Document `palimtex init`, `PalimTeX: Initialize Current Project`, first-open consent, generated `palimtex/` contents, and the fact that installation alone writes nothing. Update milestone/status records for this hardening task.

- [ ] **Step 5: Run focused tests and verify GREEN**

Run: `npx vitest run packages/extension/test/host.test.ts packages/extension/test/project-initialization.test.ts`

Expected: all focused tests pass.

- [ ] **Step 6: Run full verification and package on Windows**

Run: `npm run check`

Expected: TypeScript, ESLint, Prettier, and all Vitest tests pass.

Run: `npm run build`

Expected: all project references and the extension bundle build successfully.

Run: `npm run package:vsix`

Expected: `palimtex.vsix` is produced successfully without creating a project store outside the explicitly initialized test fixtures.

- [ ] **Step 7: Commit Task 2**

Commit: `feat(extension): require consent before project setup`
