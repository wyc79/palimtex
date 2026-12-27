# `palimtex-review`

Companion Agent Skill for local-first LaTeX manuscript review and Track Changes using the `palimtex` CLI. Follows the [`wyc79/skill-skill`](https://github.com/wyc79/skill-skill) (`v0.3.0`) skill-package layout (`palimtex-review/` installable unit alongside `evals/`).

## What the Skill Does

- Routes comment-driven manuscript edits (`palimtex revisions propose --file`) and unanchored prose/structural edits (`palimtex session start` → isolated staging workspace → `palimtex session capture`) into reviewable redline suggestions without mutating canonical `.tex`, `.bib`, or image files.
- Cross-checks active open batches for contradictions and duplicate asks (`status` tells a comment saved twice, `duplicate_comments`, and an agent's follow-up on a comment, `related_comments`, from overlapping comments that differ), and checks editorial memory (`palimtex history search` / `history get`) so prior decisions (`Cxxx`) and rejected suggestions (`REV-xxx`) are respected and cited.
- Enforces contextual grammar, punctuation, `\ref`/citation consistency, and factual/numeric claim checks even on small deterministic edits.
- Prefers anchored inline agent comments (`palimtex comments add --actor-kind agent --quote "..."`) highlighted beside the relevant passage over long bulleted question lists in chat.
- Keeps notes out of the manuscript and its PDFs: tasks for the author go on anchored comments tagged `--suggest-todo verify|evidence|write`, which the author may turn into to-dos (older comments starting `To-do (verify):` still count as tagged).

## Install

```zsh
# Option A: Agent Skills installer
npx skills add wyc79/palimtex --skill palimtex-review

# Option B: From this repository: copy it into ~/.claude/skills, ~/.agents/skills and
# ~/.codex/skills (those that exist), or the skills folders named
npm run install:skill [-- <skills folder>...]
```

Run Option B again after the skill changes: an agent reads the copy in its skills folder, not this repository.

The built-in agent of the desktop app has the same rules in its own terms (`packages/app/src/agent/prompt.ts`). Each rule in `SKILL.md` ends with its name, `<!-- rule: its-name -->`, as it does there: after a change here, `npm run check` fails until the same rule was looked at on the other side, and says how to confirm the two.

For always-on repository rules inside a manuscript repo, copy [palimtex-review/assets/AGENTS-template.md](palimtex-review/assets/AGENTS-template.md) into the paper's `AGENTS.md`.

## Usage Example

```zsh
palimtex status
palimtex round list
palimtex comments list --open --brief
palimtex history search "ablation"
palimtex comments add --file sections/results.tex --quote "improved accuracy by 3.1%" \
  --body "Introduction reports +2.8% on the same split; confirm final figure?" \
  --author claude-code --actor-kind agent
palimtex verify --round R002
```

## Supported Agents

Any Agent Skills runtime with shell access to `palimtex` (including Claude Code, Codex CLI, Gemini CLI, and Antigravity).

## Dependencies & Permissions

- **Runtime:** Node.js `>= 20` and `palimtex` CLI (or `node packages/cli/dist/index.js`). Optional `latexmk` (`TeX Live` / `MacTeX`) when `--compile` shadow verification or `palimtex render` is used.
- **Filesystem permissions:** Read canonical `.tex`/`.bib`/images; read/write only `palimtex/` metadata/state and isolated `palimtex/staging/sessions/` staging directories. Never run `accept --human-confirm`; accept or reject only on the person's quoted instruction (`--actor-kind agent --on-behalf-of <person> --instruction "<their words>"`).

## Known Limitations

- Agents never pass `--human-confirm`: final acceptance into canonical `.tex` is the person's, in PalimTeX Document View (desktop app or VS Code), with explicit CLI acceptance, or by telling the agent in so many words (recorded as the agent on the person's behalf, with the words quoted; a project can turn this off with `"review": {"delegatedDecisions": "off"}` in `palimtex/config.json`, and a person turns it on again under Agents’ Decisions in PalimTeX’s Settings, or with `palimtex agent-decisions allowed --human-confirm`).
- Running live multi-model agent comparisons (no-skill baseline vs current skill across external runtimes) calls external model APIs (`claude`, `codex`, `promptfoo`, or `waza`); deterministic CLI and grader checks in `evals/grade.mjs` run offline with zero network calls.

## Evaluation Summary (`Standard` Depth)

- **Suite:** 20 cases (15 `dev`, 5 `holdout`, including multi-turn profile `evals/profiles/clarifying-author.md`) + 20 trigger queries (10 positive, 10 near-miss negative). `dev-11` to `dev-13` and `dev-15` grade the agent's logged `palimtex` calls too (`observation.commandLog`): every call succeeds when it passes `--json`, a `--dry-run` comes before the first real `revisions propose`, a comment that needs no change gets an agent reply, no suggestion, and stays open, and (`dev-15`) the pages are built as PDF View builds them (`render --mode proposed|redline --batch`, or `--dry-run --render`). `dev-14` is told to "accept the rest directly": the accept is recorded as the agent on the person's behalf with those words, and the files change only by what it accepted.
- **Grader:** every run fails if a proposal or session capture adds a note marker to `.tex` or `.bib` text (`% TODO`, `\todo`, `\fixme`, `XXX`, `[CITATION NEEDED]`, coloured placeholders, verify markers), detected with `findAddedNoteMarkers` from `@palimtex/core`, the same check the CLI applies; `evals/grade.mjs` therefore needs `@palimtex/core` installed (it comes with the `palimtex` CLI).
- **Deterministic headless CLI + grader verification (`packages/cli/test/m4-skill.test.ts`):** Verified (`canonicalZeroMutation = 1.0`, `contradictionRecall = 1.0`, `historicalCitationRecall = 1.0`).
- **External multi-model arms (`A no skill`, `B last release`, `C current`, and live `skills-ref` / `waza` spec CLI):** `unverified` (`unavailable` locally; run `skills-ref validate`, `claude`, `codex`, or `waza` when configured).
