# PalimTeX CLI & JSON Protocol Reference

All `palimtex` commands emit `{ "schemaVersion": 1, "ok": true, "data": ... }` on success (exit `0`), or `{ "ok": false, "error": { "code", "message", "exitCode" } }` on error (`2` validation, `3` lock timeout, `4` project not found).

## Key Commands for Agents

- **Project & Round Inspection:**
  - `palimtex status`
  - `palimtex round list`
  - `palimtex round start --name "Round N"`
- **Comments (Read + Agent-Anchored Commenting):**
  - `palimtex comments list --open`
  - `palimtex comments get <commentId>`
  - `palimtex comments add --file <relPath> --quote "<unique quote>" --body "..." --author <agent> --actor-kind agent`
  - `palimtex comments reply <commentId> --body "..." [--needs-clarification] --actor-kind agent --author <agent>`
- **History & Progressive Context:**
  - `palimtex history search "<query>"` (includes rejected revisions by default; pass `--no-rejected` to exclude them)
  - `palimtex history get <id>`
  - `palimtex context --comment <commentId>` (or `--round <id>` / `--file <relPath>`)
- **Structured Proposals (`palimtex revisions propose --file <proposal.json>`):**
  ```json
  {
    "batchName": "Address C001 & nearby consistency",
    "roundId": "R002",
    "instruction": "...",
    "revisions": [
      {
        "commentIds": ["C001"],
        "groupId": "GRP-1",
        "dependsOnRevisionIds": [],
        "citedHistoryIds": ["R001:C003"],
        "explanation": "Update method claim & fix nearby agreement",
        "sourceOps": [
          {
            "opId": "op-1",
            "relPath": "sections/methods.tex",
            "from": 120,
            "to": 145,
            "expectedOriginal": "...",
            "replacement": "...",
            "contextPrefix": "...",
            "contextSuffix": "...",
            "kind": "replace"
          }
        ],
        "assetOps": []
      }
    ]
  }
  ```
- **Isolated Staging Sessions (General Editing):**
  - `palimtex session start --name "..." --instruction "..."`
  - `palimtex session status <sessionId>`
  - `palimtex session capture <sessionId> --agent <name> --instruction "..."`
  - `palimtex session discard <sessionId>`
- **Verification & Shadow Render:**
  - `palimtex verify --batch <batchId> [--compile]`
  - `palimtex render --mode proposed`
