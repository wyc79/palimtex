# PalimTeX CLI Quickstart (M1 Headless Workflow)

> **Looking for the Mac desktop app or VS Code extension?** See the [README](../README.md) for the `app-v0.1.2` Mac preview download and full setup guide. This quickstart covers the headless `palimtex` CLI workflow on an existing LaTeX paper.

Milestone 1 delivers the full headless `@palimtex/core` review engine and `palimtex` CLI. You can test it on any existing multi-file LaTeX manuscript right now without touching your paper's Git history or canonical `.tex`/`.bib`/figure files until you explicitly approve changes.

## 1. Build & Link the CLI

From the `palimtex` repository root:

```bash
npm install
npm run build
# Optional: make `palimtex` available globally on your PATH
npm link -w @palimtex/cli
```

*(Without `npm link`, run `node /path/to/palimtex/packages/cli/dist/index.js ...`.)*

## 2. Initialize on Your Paper (Zero Git Noise)

Inside your existing LaTeX project directory:

```bash
palimtex init --git-policy ignore-all --start-round "Round 1" --pretty
```

- `--git-policy ignore-all` writes `*\n` to `palimtex/.gitignore`, so `git status` in your paper repo stays clean while you try PalimTeX.
- If your paper uses multiple `\documentclass` files, pass `--root main.tex`.
- Run `palimtex status --pretty` to confirm the discovered `.tex` graph, `.bib` files, and event-log integrity.

## 3. Leave Anchored Comments & Review Proposals

```bash
# Anchor a comment by unique quote or line range
palimtex comments add --file sections/introduction.tex --quote "existing sentence" --body "Tighten motivation"
palimtex comments add --file sections/methods.tex --line 12:18 --body "Clarify equation notation"
palimtex comments list --open --pretty
```

To inspect context (including prior rounds & rejected edits) or validate/propose structured edits:

```bash
palimtex context --comment C001 --pretty
palimtex revisions validate --file proposal.json --pretty
palimtex revisions propose --file proposal.json --pretty
```

## 4. Try General-Purpose Agent Track Changes (Isolated Staging Session)

Let an agent (or yourself) edit freely inside an isolated snapshot without mutating canonical `.tex`:

```bash
# 1. Snapshot project into palimtex/staging/sessions/SES-001/
palimtex session start --name "polish-intro" --instruction "Tighten intro and add ablation figure"

# 2. Point your agent or editor at the returned stagingDir (can even run latexmk there!)
palimtex session status SES-001 --pretty

# 3. Capture diffs (supports --incremental for multi-step sessions)
palimtex session capture SES-001 --batch-name "Intro Polish"
```

## 5. Inspect Diffs, Verify, and Accept/Reject Safely

Canonical `.tex`, `.bib`, and `figures/` remain byte-for-byte unchanged until you pass `--human-confirm`:

```bash
palimtex batch show BATCH-001 --diff --pretty
palimtex verify --batch BATCH-001 --compile --pretty

# Accept a batch or individual revision (fails without --human-confirm)
palimtex revisions accept REV-001 --human-confirm
# Or reject and preserve in editorial history
palimtex revisions reject REV-002 --reason "Keep original phrasing"
```

## 6. Clean Removal

To stop trying PalimTeX on a project at any time, delete the `palimtex/` subdirectory (and `rendered_pdfs/` if you rendered PDFs into it).
