---
name: app/src/agent
description: The desktop app's built-in agent (KF D60): its conversations, its tools over the palimtex CLI, its instructions, sub-agents, and Pi behind a small interface; look here for what the agent can do, is told, keeps or costs.
depends: @earendil-works/pi-coding-agent and @earendil-works/pi-ai (pi-engine.ts, account-models.ts and command-code.ts only), @palimtex/core, the bundled palimtex CLI, ../shared
---

## Owns / does not own

Owns the agent behind the Agent tab. The tab itself is in [workbench](../workbench/AGENTS.md) (its agent-view.ts), its wiring to the window's host in ../host/agent.ts, the keys on disk in ../main/secrets.ts, what the two sides exchange in ../shared/agent.ts. The paper's memory and the instructions shared with co-authors are files of the paper, kept by core's project/agent-notes.ts; the person's own instructions are plain files in the app's data, kept by service.ts. Agents in the Terminal (Claude Code, Codex, Antigravity) are the extension's launch and not here.

## What is where

- `service.ts`: `AgentService` (`AgentCalls`): one per window: the conversations and which is in view, one over every round or a new one each time, or as chosen for one request (KF-D101), settled as it is sent (D107), deleting one, what is taken back (D106; an agent left with nothing to answer stops, D108), sign-ins, the models in use, memory; tells the page whole states in order and the words being said in the one in view
- `chat.ts`: `Chat`: one conversation at work (KF-D67): its run, what waits in it (kept over a restart and until somebody signs in), its session with the engine, how it ended while out of view; several work side by side; its words held until they are all there and checked, and written again once if they name what is not in the review (KF-D114)
- `missing.ts`: `agentMissing`: why nothing can be sent now (nobody signed in, sign-ins the system will not open, no model, no start), in words for the dialog and the tab (KF-D106)
- `conversations.ts`: `ConversationStore`, `Conversation`: each conversation as a JSONL file in the app's data folder, its title (a request's is its first comment's words, KF-D101), what waits
- `engine.ts`: the interface between PalimTeX and whatever runs the model (`AgentEngine`, `EngineSession`, `EngineEvent`, `AgentTool`, `SignInDialogue`); another agent behind the same chat implements this
- `pi-engine.ts`: `createPiEngine`: Pi as that engine: nothing but our tools and instructions (no shell, no file writing, no add-ons or instruction files from the paper's folder or the person's own Pi), keys only from PalimTeX, `SIGN_IN_WAYS` (plans, and providers paid per use), PalimTeX's name on every request, own or local models from a models.json in its data folder, `failure` (a provider's error as a sentence); a model that takes no pictures is told so
- `command-code.ts`: `commandCodeProvider`: Command Code (KF-D63), which Pi does not have: its own list of models (`readModels`, `keptModels`), where each is asked, the conversation's id it insists on, and which plan each model needs (`PLANS`, `IN_GOAT`, `FROM_PRO`, `FROM_MAX`: from its plan pages, with the date)
- `account-models.ts`: `AccountModels`: which models an account can use (KF-D64): OpenAI and OpenCode asked with its own key, the last answer kept
- `tool-parts.ts`: what tools are written with: `AGENT_NAME`, `ToolProblem` (a refusal in plain words), `ModelSlip` (the model's own mistake, shown quietly, KF-D111), `guarded`, arguments and schemas, the paths a model may name (`projectFile`, `isPaperPath`), `pathHider` (this computer's paths never reach the model)
- `real-names.ts`: what the agent names in what it records, looked up then (KF-D113): `checkNames` (the review's ids and the project's files in every argument a recording tool does not take as written; real too what the paper's LaTeX or a person in the review wrote, and files a suggestion or the call makes; else a `ModelSlip` that says which), `wordsOf` (a call's words by `asWritten` and `maybeNew`), `idsNotInReview` (the chat's); ids of either history by `REVIEW_IDS` (KF-D115)
- `paper-tools.ts`: `createPaperTools`: what the agent does with the paper: read the project's text files (the paper's first, then scripts, then data, KF-D80), look at its pictures (`look_at_picture`, KF-D70), and review through the palimtex CLI in its own process; a request with an unanswered comment is not finished (KF-D69), nor one with a change of the person's left unchecked (`change_is_right`, or a correction in its place by replaces, KF-D116); what is recorded names only what is there (KF-D112, KF-D113, `real-names.ts`); a paper never reviewed is set up when something is first recorded, if the person agrees; says which .tex files are in no document (KF-D83)
- `run-command.ts`: `runCommandTool` (KF-D81): one command, asked about with its folder, reason and the script changes it needs; run in the person's shell one at a time; what it did to the paper's files becomes a suggestion (the same picture made again keeps the one that waits), and a picture of the paper it did not reach (KF-D103), or that came out the same (KF-D112), is named; what would damage the letters of a file of the paper is put back and said, not suggested (T28). `allowed-runs.ts`: `AllowedRuns`, `similarRun`: what runs without asking in this paper, per script or everything, kept in the app's data (KF-D104). `kept-files.ts`: `KeptFiles`: copies of those files while it runs, put back after it or as the window closes; `paperFiles`, `readByPaper` (a drawing, a table or definitions the paper reads, whatever the ending, T28), `isFigure`, `isSamePicture`, `writtenSince`, `oldPictures`. `command-output.ts`: `CommandOutput`: what it wrote, readable and cut in the middle
- `skills.ts`: `SkillShelf` (KF-D82): skills installed here, other agents' and the paper's own (only read), which are on, the tools that read, find and install them; `skillParts`, `skillInFolder`. `skill-install.ts`: what is behind a link, read into memory (`parseSkillLink`, `findSkills`, `readTar`). `skill-file.ts`: the head of a SKILL.md (`skillHead`, `skillFolderName`)
- `helpers.ts`: `createDelegateTool`: sub-agents: up to four reading jobs side by side on the model chosen for them, with the looking tools only, nothing kept
- `memory-file.ts`: the file that takes instructions and notes to another computer (KF-D68): `memoryFileText`, `parseMemoryFile` (what is wrong with a file, in plain words); the service asks where, compares and loads
- `prompt.ts`: what it is told: `BASE_INSTRUCTIONS` (the palimtex-review skill's rules for an agent with tools instead of a shell), `HELPER_INSTRUCTIONS`, the models at work (`modelsInUse`, KF-D65), the person's instructions and notes (`addedInstructions`), a request's prompt; a change or comment that puts an earlier one back (`restores`, KF-D118)

## Depends on / used by

Runs in the window's extension host (a utility process). `pi-engine.ts` is bundled by itself into dist/agent and loaded when the Agent tab or Send to Agent first needs it; nothing else may import Pi. What works from Pi's own folder can be missing from the bundle (D62): `../../test/agent-bundle.test.ts` covers it.

## Build and test

`npx vitest run packages/app/test/agent`: agent.test.ts, agent-commands.test.ts, agent-skills.test.ts and the bundle: whole rounds through Pi against its scripted model (../../test/support/scripted-pi.ts) and the real CLI on fixture copies; no network, no keys. `npm run build -w packages/core -w packages/cli` first when those changed.

## Rules when changing here

- The agent suggests; the person decides. No tool accepts, rejects, resolves or writes a file of the paper. A tool that does anything outside Review (a command, a skill) shows the person exactly what (`asks`, `person.ask`) and does it on their yes; for commands that yes can be given ahead (KF-D104: per script or for everything, in this paper on this computer, taken back beside the message box), never for a skill. A change to a script is accepted unseen only when everything is allowed and the paper lets agents accept (`review.delegatedDecisions`), recorded as the agent on the person's behalf; asking tools run one after another.
- A command's process is ended by the platform's `endCommand`, with everything it started, also when the window closes: nothing in that path may wait.
- What records runs to its end once started (`record`): Stop must not leave the chat saying less than what Review shows.
- Every tool says in plain words what it is doing and did (`doing`, `done`); `notable` ones stand alone in the chat.
- A rule changed in `prompt.ts` that also holds for agents with a shell is changed in skills/palimtex-review-skill too.
- Only sign-ins and plans a provider gives to PalimTeX or to any app; never another app's registration, nor a plan kept to the tools it names (Kimi Code, Z.AI's coding plan). A new way needs its key page, a model to start on (`DEFAULT_MODELS`) and its host in `../../test/agent-bundle.test.ts`.
- Keys go to `MainCredentials` only: never into a log, a conversation, a setting or the page after they are typed.
