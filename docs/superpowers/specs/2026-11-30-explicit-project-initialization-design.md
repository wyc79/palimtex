# Explicit Project Initialization Design

## Problem

Activating the VS Code extension in any workspace containing a `.tex` file currently calls `initProject`, which creates a `palimtex/` store even when the user only installed the extension. Installation and passive activation must not modify a workspace.

## Approved behavior

- Extension installation and activation are read-only.
- `palimtex init` remains the explicit CLI initializer.
- The Command Palette exposes `PalimTeX: Initialize Current Project`.
- Opening a `.tex` or `.pdf` with a PalimTeX custom view checks for `palimtex/config.json` at the resolved project root.
- An uninitialized project prompts with `Initialize Project` and `Not Now`.
- `Initialize Project` creates the store at that one resolved root using the configured history mode. `Not Now`, dismissal, and errors create nothing.
- A declined custom editor displays a setup-required page rather than attaching review handlers or attempting recovery.
- Commands that require PalimTeX state use the same consent gate. Passive sidebar rendering may show an empty/uninitialized state but must not create files.
- Existing initialized projects continue to open without a prompt.
- Root resolution remains path-based and uses Node/VS Code APIs, with no shell-specific path construction, so Windows drive-letter and separator behavior remains supported.

## Architecture

Add a small, VS Code-independent initialization module in the extension. It owns config detection, explicit store creation, and the async consent decision, with prompt behavior injected by the extension host. `extension.ts` supplies the VS Code prompt and uses one shared gate for commands and custom editors. The PDF manager receives the same gate callback so opening a PDF through the registered custom editor cannot bypass consent.

The extension activation path no longer invokes initialization or transaction recovery. Recovery runs only after the shared gate reports that the project is initialized.

## Safety and compatibility

No core invariant changes: `initProject` remains the single initializer, and canonical `.tex`, `.bib`, PDF, and image files are untouched. The change removes an implicit write path without changing the CLI contract or the layout of existing PalimTeX projects.

## Verification

Unit tests cover missing/existing configs, consent and decline behavior, Windows-style roots where the host provides them, and the generated store location. Extension manifest tests cover the command contribution. Source-level/host tests cover the absence of activation-time initialization, while the full TypeScript, ESLint, Prettier, Vitest, build, and VSIX packaging checks guard integration.
