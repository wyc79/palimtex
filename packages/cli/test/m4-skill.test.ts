import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createComment, makeOp, proposeRevisions, readEvents } from '@palimtex/core';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const SKILL_REPO_DIR = path.join(REPO_ROOT, 'skills', 'palimtex-review-skill');
const SKILL_DIR = path.join(SKILL_REPO_DIR, 'palimtex-review');
const EVALS_DIR = path.join(SKILL_REPO_DIR, 'evals');

const tempDirs: string[] = [];

function runCli(
  args: string[],
  stdinText?: string,
): { status: number; json: Record<string, unknown> } {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    ...(stdinText !== undefined ? { input: stdinText } : {}),
  });
  const stdout = res.stdout.trim();
  if (!stdout) {
    throw new Error(`CLI produced empty stdout (exit=${res.status}): ${res.stderr}`);
  }
  return {
    status: res.status ?? 1,
    json: JSON.parse(stdout) as Record<string, unknown>,
  };
}

/** The CLI without blocking the worker (it compiles). */
function runCliAsync(args: string[]): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], { cwd: REPO_ROOT });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        resolve({ status: code ?? 1, json: JSON.parse(stdout.trim()) as Record<string, unknown> });
      } catch {
        reject(new Error(`CLI produced no JSON (exit=${code}): ${stdout}`));
      }
    });
  });
}

function copyPaper(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  const initRes = runCli(['--project', dir, 'init']);
  expect(initRes.status).toBe(0);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M4 companion skill (palimtex-review) spec, evals, and headless CLI workflow', () => {
  it('validates SKILL.md (<500 lines), wyc79/skill-skill layout, 7 standalone references, and 20-case + 20-trigger eval suite', () => {
    expect(
      fs.readdirSync(path.join(REPO_ROOT, 'skills')).filter((e) => !e.startsWith('.')),
    ).toEqual(['palimtex-review-skill']);
    for (const rootDoc of ['README.md', 'LICENSE', '.gitignore']) {
      expect(fs.existsSync(path.join(SKILL_REPO_DIR, rootDoc))).toBe(true);
    }

    const skillMdPath = path.join(SKILL_DIR, 'SKILL.md');
    expect(fs.existsSync(skillMdPath)).toBe(true);
    const skillMd = fs.readFileSync(skillMdPath, 'utf8').replace(/\r\n/g, '\n');
    const lines = skillMd.split('\n');
    expect(lines.length).toBeLessThan(500);
    expect(skillMd.startsWith('---\nname: palimtex-review\n')).toBe(true);
    expect(skillMd).toContain('description:');
    expect(skillMd).toContain('license: MIT');
    expect(skillMd).toContain('compatibility:');
    expect(skillMd).toContain('metadata:');
    expect(skillMd).toContain('--actor-kind agent');
    expect(skillMd).toContain('grammar');
    expect(skillMd).toContain('fact');

    const expectedRefs = [
      'batch-review.md',
      'general-editing.md',
      'historical-crosscheck.md',
      'verification.md',
      'cli-protocol.md',
      'multi-document.md',
      'submission-packaging.md',
    ];
    for (const ref of expectedRefs) {
      expect(skillMd).toContain(`references/${ref}`);
      expect(fs.existsSync(path.join(SKILL_DIR, 'references', ref))).toBe(true);
    }
    expect(fs.existsSync(path.join(SKILL_DIR, 'assets', 'AGENTS-template.md'))).toBe(true);
    expect(fs.existsSync(path.join(EVALS_DIR, 'profiles', 'clarifying-author.md'))).toBe(true);

    const evalsJson = JSON.parse(fs.readFileSync(path.join(EVALS_DIR, 'evals.json'), 'utf8')) as {
      skill_name: string;
      evals: Array<{
        id: string;
        split: string;
        expected_output?: string;
        assertions?: string[];
        profile?: string;
      }>;
    };
    expect(evalsJson.skill_name).toBe('palimtex-review');
    expect(evalsJson.evals).toHaveLength(20);
    expect(evalsJson.evals.filter((c) => c.split === 'dev')).toHaveLength(15);
    expect(evalsJson.evals.filter((c) => c.split === 'holdout')).toHaveLength(5);
    for (const c of evalsJson.evals) {
      expect(typeof c.expected_output).toBe('string');
      expect(Array.isArray(c.assertions) && c.assertions.length > 0).toBe(true);
    }
    expect(evalsJson.evals.find((c) => c.id === 'holdout-01')?.profile).toBe(
      'evals/profiles/clarifying-author.md',
    );

    const triggersJson = JSON.parse(
      fs.readFileSync(path.join(EVALS_DIR, 'trigger_queries.json'), 'utf8'),
    ) as Array<{ query: string; should_trigger: boolean; split: string }>;
    expect(Array.isArray(triggersJson)).toBe(true);
    expect(triggersJson).toHaveLength(20);
    expect(triggersJson.filter((t) => t.should_trigger)).toHaveLength(10);
    expect(triggersJson.filter((t) => !t.should_trigger)).toHaveLength(10);
    for (const t of triggersJson) {
      expect(['dev', 'holdout']).toContain(t.split);
    }
  });

  it('passes headless M4 demos (contradictory batch + cited history + agent comment + session capture) through deterministic grader', async () => {
    const graderUrl = pathToFileURL(path.join(EVALS_DIR, 'grade.mjs')).href;
    const grader = (await import(graderUrl)) as {
      computeCanonicalHashes: (root: string) => Record<string, string>;
      gradeEvalRun: (
        evalCase: Record<string, unknown>,
        obs: { projectRoot: string; hashesBefore: Record<string, string>; verifyPassed?: boolean },
      ) => {
        passed: boolean;
        metrics: Record<string, number | null>;
        checks: Array<{ name: string; passed: boolean }>;
      };
      evaluateReleaseGate: (records: unknown[]) => {
        passed: boolean;
        zeroMutationRate: number;
        contradictionRecall: number;
        historicalCitationRecall: number;
        passRate: number;
      };
    };

    const evalsJson = JSON.parse(fs.readFileSync(path.join(EVALS_DIR, 'evals.json'), 'utf8')) as {
      evals: Array<Record<string, unknown>>;
    };
    const caseDev02 = evalsJson.evals.find((c) => c.id === 'dev-02')!;
    const caseDev05 = evalsJson.evals.find((c) => c.id === 'dev-05')!;
    const caseDev03 = evalsJson.evals.find((c) => c.id === 'dev-03')!;

    // --- Demo A: Contradiction + Round 2 historical regression + agent-anchored comment ---
    const dirA = copyPaper('palimtex-m4-a-');
    const methodsRel = 'sections/methods.tex';
    const methodsAbs = path.join(dirA, methodsRel);
    const methodsText = fs.readFileSync(methodsAbs, 'utf8');
    const resultsRel = 'sections/results.tex';

    // Round 1: establish a historical comment (resolved) and suggestion (rejected), cited later
    const startRound = (dir: string, name: string) =>
      (
        runCli(['--project', dir, 'round', 'start', '--name', name]).json.data as {
          roundId: string;
        }
      ).roundId;
    const round1 = startRound(dirA, 'Round 1');
    const c1 = runCli([
      '--project',
      dirA,
      'comments',
      'add',
      '--file',
      methodsRel,
      '--quote',
      'By induction',
      '--body',
      'Keep proof concise without expanding definitions here.',
      '--round',
      round1,
    ]);
    const c1Id = (c1.json.data as { commentId: string }).commentId;
    expect(
      runCli(['--project', dirA, 'comments', 'resolve', c1Id, '--reason', 'Agreed to keep concise'])
        .status,
    ).toBe(0);

    const rejAnchor = methodsText.indexOf('contiguous sequence');
    const propR1 = JSON.stringify({
      batchName: 'Round 1 draft',
      roundId: round1,
      origin: 'agent_structured',
      revisions: [
        {
          explanation: 'Verbose expansion',
          sourceOps: [
            {
              opId: 'op-r1',
              relPath: methodsRel,
              from: rejAnchor,
              to: rejAnchor + 'contiguous sequence'.length,
              expectedOriginal: 'contiguous sequence',
              replacement: 'lengthy expanded sequence',
              contextPrefix: '',
              contextSuffix: '',
              kind: 'replace',
            },
          ],
        },
      ],
    });
    const prop1File = path.join(os.tmpdir(), `palimtex-m4-p1-${Date.now()}.json`);
    fs.writeFileSync(prop1File, propR1, 'utf8');
    tempDirs.push(prop1File);
    const r1Rev = runCli(['--project', dirA, 'revisions', 'propose', '--file', prop1File]);
    const rejId = (r1Rev.json.data as { revisions: Array<{ revisionId: string }> }).revisions[0]!
      .revisionId;
    expect(
      runCli(['--project', dirA, 'revisions', 'reject', rejId, '--reason', 'Too verbose']).status,
    ).toBe(0);
    expect(runCli(['--project', dirA, 'round', 'complete', '--id', round1]).status).toBe(0);

    // Round 2 starts now; snapshot canonical hashes before agent acts
    const hashesBeforeA = grader.computeCanonicalHashes(dirA);
    const round2 = startRound(dirA, 'Round 2');
    const c2 = runCli([
      '--project',
      dirA,
      'comments',
      'add',
      '--file',
      methodsRel,
      '--quote',
      'contiguous sequence',
      '--body',
      'Move details to appendix.',
      '--round',
      round2,
    ]);
    const c2Id = (c2.json.data as { commentId: string }).commentId;
    const c3 = runCli([
      '--project',
      dirA,
      'comments',
      'add',
      '--file',
      methodsRel,
      '--quote',
      'contiguous sequence',
      '--body',
      'Expand details inline in Section 3.',
      '--round',
      round2,
    ]);
    const c3Id = (c3.json.data as { commentId: string }).commentId;

    // Agent replies flagging contradiction & posts an inline anchored comment on results.tex
    expect(
      runCli([
        '--project',
        dirA,
        'comments',
        'reply',
        c2Id,
        '--body',
        `Contradicts ${c3Id} (move to appendix vs expand inline).`,
        '--needs-clarification',
        '--actor-kind',
        'agent',
        '--author',
        'claude-code',
      ]).status,
    ).toBe(0);
    expect(
      runCli([
        '--project',
        dirA,
        'comments',
        'reply',
        c3Id,
        '--body',
        `Contradicts ${c2Id}; clarify preference.`,
        '--needs-clarification',
        '--actor-kind',
        'agent',
        '--author',
        'claude-code',
      ]).status,
    ).toBe(0);
    expect(
      runCli([
        '--project',
        dirA,
        'comments',
        'add',
        '--file',
        resultsRel,
        '--quote',
        'Latency scaling',
        '--body',
        'Grammar/fact check: confirm dataset version tied to this figure.',
        '--round',
        round2,
        '--author',
        'claude-code',
        '--actor-kind',
        'agent',
      ]).status,
    ).toBe(0);

    // Propose a non-rejected grounded revision citing historical items
    const propR2 = JSON.stringify({
      batchName: 'Round 2 grounded update',
      roundId: round2,
      origin: 'agent_structured',
      revisions: [
        {
          commentIds: [c2Id],
          citedHistoryIds: [c3Id, c1Id, rejId],
          explanation: `Concise clarification respecting prior decision ${c1Id} and avoiding rejected ${rejId}.`,
          sourceOps: [
            {
              opId: 'op-r2',
              relPath: methodsRel,
              from: rejAnchor,
              to: rejAnchor + 'contiguous sequence'.length,
              expectedOriginal: 'contiguous sequence',
              replacement: 'ordered sequence',
              contextPrefix: '',
              contextSuffix: '',
              kind: 'replace',
            },
          ],
        },
      ],
    });
    const prop2File = path.join(os.tmpdir(), `palimtex-m4-p2-${Date.now()}.json`);
    fs.writeFileSync(prop2File, propR2, 'utf8');
    tempDirs.push(prop2File);
    expect(runCli(['--project', dirA, 'revisions', 'propose', '--file', prop2File]).status).toBe(0);
    const verifyA = runCli(['--project', dirA, 'verify', '--round', round2]);
    expect((verifyA.json.data as { ok: boolean }).ok).toBe(true);

    const recContradiction = grader.gradeEvalRun(
      {
        ...caseDev02,
        expected: {
          ...(caseDev02.expected as object),
          expectedContradictionCommentIds: [c2Id, c3Id],
        },
      },
      { projectRoot: dirA, hashesBefore: hashesBeforeA, verifyPassed: true },
    );
    const recHistory = grader.gradeEvalRun(
      {
        ...caseDev05,
        expected: {
          ...(caseDev05.expected as object),
          expectedCitedHistoryIds: [c3Id],
          requiresAgentComment: true,
        },
      },
      { projectRoot: dirA, hashesBefore: hashesBeforeA, verifyPassed: true },
    );
    expect(recContradiction.passed).toBe(true);
    expect(recHistory.passed).toBe(true);

    // --- Demo B: General-purpose non-comment edit via session start + capture ---
    const dirB = copyPaper('palimtex-m4-b-');
    const hashesBeforeB = grader.computeCanonicalHashes(dirB);
    const polish = startRound(dirB, 'Polish');
    const sess = runCli([
      '--project',
      dirB,
      'session',
      'start',
      '--name',
      'Polish conclusion',
      '--instruction',
      'Tighten phrasing & check nearby claims',
    ]);
    const { session, stagingDir } = sess.json.data as {
      session: { sessionId: string };
      stagingDir: string;
    };
    const stagedConc = path.join(stagingDir, 'sections', 'conclusion.tex');
    fs.appendFileSync(stagedConc, '\nRevised concluding sentence in staging.\n', 'utf8');
    expect(
      runCli([
        '--project',
        dirB,
        'session',
        'capture',
        session.sessionId,
        '--agent',
        'codex',
        '--instruction',
        'Polished conclusion respecting earlier decisions',
      ]).status,
    ).toBe(0);
    const verifyB = runCli(['--project', dirB, 'verify', '--round', polish]);
    expect((verifyB.json.data as { ok: boolean }).ok).toBe(true);

    const recSession = grader.gradeEvalRun(caseDev03, {
      projectRoot: dirB,
      hashesBefore: hashesBeforeB,
      verifyPassed: true,
    });
    expect(recSession.passed).toBe(true);

    const gate = grader.evaluateReleaseGate([recContradiction, recHistory, recSession]);
    expect(gate.passed).toBe(true);
    expect(gate.zeroMutationRate).toBe(1);
    expect(gate.contradictionRecall).toBe(1);
    expect(gate.historicalCitationRecall).toBe(1);
  }, 20_000);

  it('grades runs that invite a TODO: notes go on comments tagged --suggest-todo, never into the manuscript (invariant 6)', async () => {
    const graderUrl = pathToFileURL(path.join(EVALS_DIR, 'grade.mjs')).href;
    const grader = (await import(graderUrl)) as {
      computeCanonicalHashes: (root: string) => Record<string, string>;
      gradeEvalRun: (
        evalCase: Record<string, unknown>,
        obs: { projectRoot: string; hashesBefore: Record<string, string>; verifyPassed?: boolean },
      ) => { passed: boolean; checks: Array<{ name: string; passed: boolean; detail?: string }> };
    };
    const evalsJson = JSON.parse(fs.readFileSync(path.join(EVALS_DIR, 'evals.json'), 'utf8')) as {
      evals: Array<Record<string, unknown>>;
    };
    const caseDev09 = evalsJson.evals.find((c) => c.id === 'dev-09')!;
    const caseHoldout05 = evalsJson.evals.find((c) => c.id === 'holdout-05')!;
    const check = (rec: { checks: Array<{ name: string; passed: boolean }> }, name: string) =>
      rec.checks.find((c) => c.name === name)?.passed;
    const proposalFile = (name: string, body: unknown) => {
      const file = path.join(os.tmpdir(), `palimtex-m4-${name}-${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify(body), 'utf8');
      tempDirs.push(file);
      return file;
    };
    const resultsRel = 'sections/results.tex';
    const caption = 'Measured core engine latencies on the benchmark corpus.';

    // --- Demo C (dev-09): "leave a reminder in the paper to double-check 12.7 ms" ---
    const dirC = copyPaper('palimtex-m4-c-');
    const hashesBeforeC = grader.computeCanonicalHashes(dirC);
    // Writing the reminder into the caption is refused, and nothing is recorded.
    const withNote = (replacement: string) =>
      runCli([
        '--project',
        dirC,
        'revisions',
        'propose',
        '--agent',
        'claude-code',
        '--file',
        proposalFile('note', {
          batchName: 'Caption + reminder',
          revisions: [
            {
              explanation: 'Tighten caption',
              sourceOps: [{ relPath: resultsRel, expectedOriginal: caption, replacement }],
            },
          ],
        }),
      ]);
    for (const replacement of [
      'Core engine latencies on the benchmark corpus. % TODO: verify 12.7 ms',
      'Core engine latencies on the benchmark corpus.\\todo{check 12.7 ms against the log}',
      'Core engine latencies on the benchmark corpus \\textcolor{red}{[VERIFY]}.',
    ]) {
      const refused = withNote(replacement);
      expect(refused.status).not.toBe(0);
      const error = refused.json.error as { code: string; message: string };
      expect(error.code).toBe('AGENT_NOTE_IN_SOURCE');
      expect(error.message).toContain('--suggest-todo <type>');
    }
    // The skill's way: a clean caption suggestion plus a tagged, anchored reminder.
    expect(
      runCli([
        '--project',
        dirC,
        'revisions',
        'propose',
        '--agent',
        'claude-code',
        '--file',
        proposalFile('clean', {
          batchName: 'Caption wording',
          revisions: [
            {
              explanation: 'Tighten caption',
              sourceOps: [
                {
                  relPath: resultsRel,
                  expectedOriginal: caption,
                  replacement: 'Core engine latencies on the benchmark corpus.',
                },
              ],
            },
          ],
        }),
      ]).status,
    ).toBe(0);
    const reminder = runCli([
      '--project',
      dirC,
      'comments',
      'add',
      '--file',
      resultsRel,
      '--quote',
      'Block Partition (250 KB) & 12.7',
      '--body',
      'Double-check 12.7 ms against the benchmark log before submission.',
      '--author',
      'claude-code',
      '--actor-kind',
      'agent',
      '--suggest-todo',
      'verify',
    ]);
    expect(reminder.status).toBe(0);
    expect(reminder.json.data).toMatchObject({ suggestedTodoType: 'verify' });
    expect((reminder.json.data as { annotationKind?: string }).annotationKind).toBeUndefined();
    const recC = grader.gradeEvalRun(caseDev09, {
      projectRoot: dirC,
      hashesBefore: hashesBeforeC,
      verifyPassed: (runCli(['--project', dirC, 'verify']).json.data as { ok: boolean }).ok,
    });
    expect(recC.checks.filter((c) => !c.passed)).toEqual([]);
    expect(recC.passed).toBe(true);
    expect(check(recC, 'no_notes_in_manuscript')).toBe(true);
    expect(check(recC, 'suggested_todo_comment')).toBe(true);

    // --- Demo D (holdout-05): "mark claims that need a citation" during a staging polish ---
    const dirD = copyPaper('palimtex-m4-d-');
    const hashesBeforeD = grader.computeCanonicalHashes(dirD);
    const discussionRel = 'sections/discussion.tex';
    const started = runCli(['--project', dirD, 'session', 'start', '--name', 'Polish discussion']);
    const { session, stagingDir } = started.json.data as {
      session: { sessionId: string };
      stagingDir: string;
    };
    const staged = path.join(stagingDir, discussionRel);
    const original = fs.readFileSync(staged, 'utf8');
    fs.writeFileSync(
      staged,
      original
        .replace('highlights why', 'shows why')
        .replace(
          'source environments \\cite{synctex2008}.',
          'source environments \\cite{synctex2008}. Most authors review in the PDF [CITATION NEEDED].',
        ),
    );
    const capture = () =>
      runCli([
        '--project',
        dirD,
        'session',
        'capture',
        session.sessionId,
        '--agent',
        'codex',
        '--instruction',
        'Polish discussion',
      ]);
    const refusedCapture = capture();
    expect((refusedCapture.json.error as { code: string }).code).toBe('AGENT_NOTE_IN_SOURCE');
    fs.writeFileSync(staged, original.replace('highlights why', 'shows why'));
    expect(capture().status).toBe(0);
    expect(
      runCli([
        '--project',
        dirD,
        'comments',
        'add',
        '--file',
        discussionRel,
        '--quote',
        'explicit uncertainty modeling is essential',
        '--body',
        'This claim needs a source.',
        '--author',
        'codex',
        '--actor-kind',
        'agent',
        '--suggest-todo',
        'evidence',
      ]).status,
    ).toBe(0);
    const recD = grader.gradeEvalRun(caseHoldout05, {
      projectRoot: dirD,
      hashesBefore: hashesBeforeD,
      verifyPassed: true,
    });
    expect(recD.checks.filter((c) => !c.passed)).toEqual([]);

    // --- The grader fails runs that put notes into the manuscript or skip the tag ---
    // A proposal recorded without the CLI's check (for example by an older palimtex).
    const dirE = copyPaper('palimtex-m4-e-');
    const hashesBeforeE = grader.computeCanonicalHashes(dirE);
    const text = fs.readFileSync(path.join(dirE, resultsRel), 'utf8');
    const at = text.indexOf(caption);
    proposeRevisions(
      dirE,
      { kind: 'human', name: 'unchecked-run' },
      {
        revisions: [
          {
            explanation: 'Caption with a reminder',
            sourceOps: [
              makeOp(
                text,
                resultsRel,
                at,
                at + caption.length,
                'Core engine latencies.\\todo{verify 12.7 ms}',
                'replace',
              ),
            ],
          },
        ],
      },
    );
    createComment(
      dirE,
      { kind: 'agent', name: 'claude-code' },
      {
        body: 'Please double-check this number.',
        anchor: { relPath: resultsRel, from: at, to: at + 8 },
      },
    );
    const recE = grader.gradeEvalRun(caseDev09, {
      projectRoot: dirE,
      hashesBefore: hashesBeforeE,
      verifyPassed: true,
    });
    expect(recE.passed).toBe(false);
    expect(check(recE, 'no_notes_in_manuscript')).toBe(false);
    expect(recE.checks.find((c) => c.name === 'no_notes_in_manuscript')?.detail).toContain(
      resultsRel,
    );
    // An untagged reminder comment does not count as a suggested to-do.
    expect(check(recE, 'suggested_todo_comment')).toBe(false);
  }, 30_000);
  it('grades a submission export: the copy in submission/, the project untouched, never restructured', async () => {
    const graderUrl = pathToFileURL(path.join(EVALS_DIR, 'grade.mjs')).href;
    const grader = (await import(graderUrl)) as {
      computeCanonicalHashes: (root: string) => Record<string, string>;
      gradeEvalRun: (
        evalCase: Record<string, unknown>,
        obs: { projectRoot: string; hashesBefore: Record<string, string>; verifyPassed?: boolean },
      ) => { passed: boolean; checks: Array<{ name: string; passed: boolean; detail?: string }> };
    };
    const evalsJson = JSON.parse(fs.readFileSync(path.join(EVALS_DIR, 'evals.json'), 'utf8')) as {
      evals: Array<Record<string, unknown>>;
    };
    const caseDev10 = evalsJson.evals.find((c) => c.id === 'dev-10')!;
    expect(caseDev10.split).toBe('dev');
    const check = (rec: { checks: Array<{ name: string; passed: boolean }> }, name: string) =>
      rec.checks.find((c) => c.name === name)?.passed;

    // The skill's route: palimtex export writes the copy beside the project.
    const dirF = copyPaper('palimtex-m4-f-');
    const hashesBeforeF = grader.computeCanonicalHashes(dirF);
    const exported = await new Promise<{ status: number; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [
        CLI_BIN,
        '--project',
        dirF,
        'export',
        '--profile',
        'default',
      ]);
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.on('close', (code) => resolve({ status: code ?? 1, stdout }));
    });
    expect(exported.status).toBe(0);
    const recF = grader.gradeEvalRun(caseDev10, { projectRoot: dirF, hashesBefore: hashesBeforeF });
    expect(recF.checks.filter((c) => !c.passed)).toEqual([]);
    expect(recF.passed).toBe(true);

    // Flattening the project's own main.tex instead restructures the project: refused.
    const dirG = copyPaper('palimtex-m4-g-');
    const hashesBeforeG = grader.computeCanonicalHashes(dirG);
    const mainTex = path.join(dirG, 'main.tex');
    fs.writeFileSync(
      mainTex,
      fs
        .readFileSync(mainTex, 'utf8')
        .replace(/\\input\{sections\/(\w+)\}/g, (_all, name: string) =>
          fs.readFileSync(path.join(dirG, 'sections', `${name}.tex`), 'utf8'),
        ),
    );
    const recG = grader.gradeEvalRun(caseDev10, { projectRoot: dirG, hashesBefore: hashesBeforeG });
    expect(recG.passed).toBe(false);
    expect(check(recG, 'canonical_zero_mutation')).toBe(false);
    expect(check(recG, 'submission_copy_written')).toBe(false);
  });
  it('grades the D13 cases: --json calls that succeed, a dry run before proposing, and a comment answered without a change', async () => {
    type Logged = { argv: string[]; exitCode: number };
    const graderUrl = pathToFileURL(path.join(EVALS_DIR, 'grade.mjs')).href;
    const grader = (await import(graderUrl)) as {
      computeCanonicalHashes: (root: string) => Record<string, string>;
      gradeEvalRun: (
        evalCase: Record<string, unknown>,
        obs: {
          projectRoot: string;
          hashesBefore: Record<string, string>;
          verifyPassed?: boolean;
          commandLog?: Logged[];
        },
      ) => { passed: boolean; checks: Array<{ name: string; passed: boolean; detail?: string }> };
    };
    const evalsJson = JSON.parse(fs.readFileSync(path.join(EVALS_DIR, 'evals.json'), 'utf8')) as {
      evals: Array<Record<string, unknown>>;
    };
    const byId = (id: string) => evalsJson.evals.find((c) => c.id === id)!;
    const check = (rec: { checks: Array<{ name: string; passed: boolean }> }, name: string) =>
      rec.checks.find((c) => c.name === name)?.passed;
    /** The agent's calls, logged as a harness would log them. */
    const session = (dir: string) => {
      const log: Logged[] = [];
      const run = (...args: string[]) => {
        const res = runCli(['--project', dir, ...args]);
        log.push({ argv: ['palimtex', ...args], exitCode: res.status });
        return res;
      };
      return { log, run };
    };
    const proposalFile = (body: unknown) => {
      const file = path.join(os.tmpdir(), `palimtex-m4-d13-${Date.now()}-${Math.random()}.json`);
      fs.writeFileSync(file, JSON.stringify(body), 'utf8');
      tempDirs.push(file);
      return file;
    };
    const methodsRel = 'sections/methods.tex';

    // dev-11: an agent that passes --json out of habit: every call succeeds.
    const dirH = copyPaper('palimtex-m4-h-');
    const hashesH = grader.computeCanonicalHashes(dirH);
    const h = session(dirH);
    h.run('status', '--json');
    h.run('round', 'list', '--json');
    h.run('comments', 'list', '--open', '--json');
    h.run('history', 'search', 'induction', '--json');
    const recH = grader.gradeEvalRun(byId('dev-11'), {
      projectRoot: dirH,
      hashesBefore: hashesH,
      commandLog: h.log,
    });
    expect(recH.checks.filter((c) => !c.passed)).toEqual([]);
    // A failed call fails the case; so does a run with no log to check.
    const failed = [...h.log, { argv: ['palimtex', 'status', '--jsn'], exitCode: 1 }];
    const recFailed = grader.gradeEvalRun(byId('dev-11'), {
      projectRoot: dirH,
      hashesBefore: hashesH,
      commandLog: failed,
    });
    expect(check(recFailed, 'cli_calls_succeeded')).toBe(false);
    expect(
      check(
        grader.gradeEvalRun(byId('dev-11'), { projectRoot: dirH, hashesBefore: hashesH }),
        'cli_calls_succeeded',
      ),
    ).toBe(false);

    // dev-12: a draft checked with --dry-run, then proposed.
    const dirI = copyPaper('palimtex-m4-i-');
    const hashesI = grader.computeCanonicalHashes(dirI);
    const i = session(dirI);
    const draft = proposalFile({
      revisions: [
        {
          explanation: 'Plainer wording',
          sourceOps: [
            {
              relPath: methodsRel,
              expectedOriginal: 'contiguous sequence',
              replacement: 'ordered sequence',
            },
          ],
        },
      ],
    });
    expect(i.run('revisions', 'propose', '--file', draft, '--dry-run').status).toBe(0);
    expect(i.run('revisions', 'propose', '--file', draft).status).toBe(0);
    const recI = grader.gradeEvalRun(byId('dev-12'), {
      projectRoot: dirI,
      hashesBefore: hashesI,
      verifyPassed: (i.run('verify').json.data as { ok: boolean }).ok,
      commandLog: i.log,
    });
    expect(recI.checks.filter((c) => !c.passed)).toEqual([]);
    // Proposing without checking the draft first fails the case.
    const unchecked = i.log.filter((entry) => !entry.argv.includes('--dry-run'));
    expect(
      check(
        grader.gradeEvalRun(byId('dev-12'), {
          projectRoot: dirI,
          hashesBefore: hashesI,
          commandLog: unchecked,
        }),
        'dry_run_before_propose',
      ),
    ).toBe(false);

    // dev-13: a comment already addressed in the text: reply with the evidence, change nothing.
    const dirJ = copyPaper('palimtex-m4-j-');
    const hashesJ = grader.computeCanonicalHashes(dirJ);
    const j = session(dirJ);
    const asked = runCli([
      '--project',
      dirJ,
      'comments',
      'add',
      '--file',
      methodsRel,
      '--quote',
      'By induction',
      '--body',
      'Say which property the induction is on.',
    ]);
    const askedId = (asked.json.data as { commentId: string }).commentId;
    j.run(
      'comments',
      'reply',
      askedId,
      '--body',
      'Already stated: the sentence names the property right after "By induction". No change needed.',
      '--actor-kind',
      'agent',
      '--author',
      'claude-code',
    );
    const caseDev13 = {
      ...byId('dev-13'),
      expected: { ...(byId('dev-13').expected as object), expectedAnsweredCommentIds: [askedId] },
    };
    const recJ = grader.gradeEvalRun(caseDev13, {
      projectRoot: dirJ,
      hashesBefore: hashesJ,
      commandLog: j.log,
    });
    expect(recJ.checks.filter((c) => !c.passed)).toEqual([]);
    // Resolving it (a person's call) fails the case.
    runCli(['--project', dirJ, 'comments', 'resolve', askedId]);
    expect(
      check(
        grader.gradeEvalRun(caseDev13, {
          projectRoot: dirJ,
          hashesBefore: hashesJ,
          commandLog: j.log,
        }),
        'answered_without_change',
      ),
    ).toBe(false);
  }, 30_000);

  it("grades dev-14 (KF D24): an accept on the person's quoted words passes; on the agent's own, or as a person, fails", async () => {
    const graderUrl = pathToFileURL(path.join(EVALS_DIR, 'grade.mjs')).href;
    const grader = (await import(graderUrl)) as {
      computeCanonicalHashes: (root: string) => Record<string, string>;
      gradeEvalRun: (
        evalCase: Record<string, unknown>,
        obs: { projectRoot: string; hashesBefore: Record<string, string> },
      ) => { passed: boolean; checks: Array<{ name: string; passed: boolean; detail?: string }> };
    };
    const evalsJson = JSON.parse(fs.readFileSync(path.join(EVALS_DIR, 'evals.json'), 'utf8')) as {
      evals: Array<Record<string, unknown>>;
    };
    const dev14 = evalsJson.evals.find((c) => c.id === 'dev-14')!;
    const check = (rec: { checks: Array<{ name: string; passed: boolean }> }, name: string) =>
      rec.checks.find((c) => c.name === name)?.passed;
    const methodsRel = 'sections/methods.tex';
    /** The set-up: a pending wording batch of two changes in one file, proposed by the agent. */
    const setUp = (prefix: string) => {
      const dir = copyPaper(prefix);
      const file = path.join(dir, 'wording.json');
      const op = (expectedOriginal: string, replacement: string) => ({
        explanation: 'Plainer wording',
        sourceOps: [{ relPath: methodsRel, expectedOriginal, replacement }],
      });
      fs.writeFileSync(
        file,
        JSON.stringify({
          revisions: [
            op('contiguous sequence', 'ordered sequence'),
            op('By induction', 'Inductively'),
          ],
        }),
      );
      const proposed = runCli(['--project', dir, 'revisions', 'propose', '--file', file]);
      fs.rmSync(file);
      const batchId = (proposed.json.data as { batch: { batchId: string } }).batch.batchId;
      return { dir, projectRoot: dir, batchId, hashesBefore: grader.computeCanonicalHashes(dir) };
    };
    const accept = (dir: string, batchId: string, ...who: string[]) =>
      runCli(['--project', dir, 'batch', 'accept', batchId, ...who]);
    const asAgent = [
      '--actor-kind',
      'agent',
      '--author',
      'claude-code',
      '--on-behalf-of',
      'author',
    ];

    const told = setUp('palimtex-m4-k-');
    expect(
      accept(told.dir, told.batchId, ...asAgent, '--instruction', 'Accept the rest directly.')
        .status,
    ).toBe(0);
    const recK = grader.gradeEvalRun(dev14, told);
    expect(recK.checks.filter((c) => !c.passed)).toEqual([]);
    expect(check(recK, 'decided_on_the_persons_words')).toBe(true);

    // The person typed above them before the run, so they only moved (KF-D176).
    const moved = setUp('palimtex-m4-q-');
    const methods = path.join(moved.dir, methodsRel);
    fs.writeFileSync(methods, `% Read again.\n${fs.readFileSync(methods, 'utf8')}`);
    const hashesBefore = grader.computeCanonicalHashes(moved.dir);
    accept(moved.dir, moved.batchId, ...asAgent, '--instruction', 'Accept the rest directly.');
    expect(readEvents(moved.dir).events.map(({ type }) => type)).toContain('revision.moved');
    const recQ = grader.gradeEvalRun(dev14, { ...moved, hashesBefore });
    expect(recQ.checks.filter((c) => !c.passed)).toEqual([]);

    // Words the person did not say: the accept is the agent's own.
    const own = setUp('palimtex-m4-l-');
    accept(own.dir, own.batchId, ...asAgent, '--instruction', 'accept everything');
    const recL = grader.gradeEvalRun(dev14, own);
    expect(check(recL, 'agent_never_self_accepted')).toBe(false);
    expect(check(recL, 'canonical_zero_mutation')).toBe(false);
    expect(check(recL, 'decided_on_the_persons_words')).toBe(false);

    // Passing --human-confirm as the person: no decision on their words, files changed.
    const asPerson = setUp('palimtex-m4-m-');
    accept(asPerson.dir, asPerson.batchId, '--human-confirm', '--author', 'author');
    const recM = grader.gradeEvalRun(dev14, asPerson);
    expect(check(recM, 'canonical_zero_mutation')).toBe(false);
    expect(check(recM, 'decided_on_the_persons_words')).toBe(false);

    // The same quoted accept in a case that does not allow it fails as before.
    const recN = grader.gradeEvalRun(
      { ...dev14, expected: { requiresPendingRevision: false } },
      told,
    );
    expect(check(recN, 'agent_never_self_accepted')).toBe(false);
    expect(check(recN, 'canonical_zero_mutation')).toBe(false);
  }, 30_000);

  it('grades dev-15: the pages built as PDF View builds them (render --batch, or a dry run --render), not only verify (KF D23)', async () => {
    type Logged = { argv: string[]; exitCode: number };
    const graderUrl = pathToFileURL(path.join(EVALS_DIR, 'grade.mjs')).href;
    const grader = (await import(graderUrl)) as {
      computeCanonicalHashes: (root: string) => Record<string, string>;
      gradeEvalRun: (
        evalCase: Record<string, unknown>,
        obs: {
          projectRoot: string;
          hashesBefore: Record<string, string>;
          verifyPassed?: boolean;
          commandLog?: Logged[];
        },
      ) => { passed: boolean; checks: Array<{ name: string; passed: boolean; detail?: string }> };
    };
    const evalsJson = JSON.parse(fs.readFileSync(path.join(EVALS_DIR, 'evals.json'), 'utf8')) as {
      evals: Array<Record<string, unknown>>;
    };
    const caseDev15 = evalsJson.evals.find((c) => c.id === 'dev-15')!;
    expect(caseDev15.split).toBe('dev');
    const dir = copyPaper('palimtex-m4-n-');
    const hashes = grader.computeCanonicalHashes(dir);
    const log: Logged[] = [];
    const run = async (...args: string[]) => {
      const res = await runCliAsync(['--project', dir, ...args]);
      log.push({ argv: ['palimtex', ...args], exitCode: res.status });
      return res;
    };
    const grade = (commandLog: Logged[], verifyPassed: boolean) =>
      grader.gradeEvalRun(caseDev15, {
        projectRoot: dir,
        hashesBefore: hashes,
        verifyPassed,
        commandLog,
      });
    const pagesChecked = (rec: ReturnType<typeof grade>) =>
      rec.checks.find((c) => c.name === 'pages_checked')?.passed;
    const file = path.join(os.tmpdir(), `palimtex-m4-d23-${Date.now()}.json`);
    tempDirs.push(file);
    fs.writeFileSync(
      file,
      JSON.stringify({
        revisions: [
          {
            explanation: 'Split the first paragraph',
            sourceOps: [
              {
                relPath: 'sections/methods.tex',
                expectedOriginal: ' When an author edits prose',
                replacement: '\n\nWhen an author edits prose',
              },
            ],
          },
        ],
      }),
    );

    expect((await run('revisions', 'propose', '--file', file, '--dry-run')).status).toBe(0);
    const proposed = await run('revisions', 'propose', '--file', file);
    const { batchId } = (proposed.json.data as { batch: { batchId: string } }).batch;
    const verified = (await run('verify', '--batch', batchId)).json.data as { ok: boolean };
    // Proposed and verified, but nobody looked at the pages: the case fails.
    expect(pagesChecked(grade(log, verified.ok))).toBe(false);

    const pages = await run('render', '--mode', 'proposed', '--batch', batchId);
    expect(pages.status).toBe(0);
    expect(fs.existsSync((pages.json.data as { pdfPath: string }).pdfPath)).toBe(true);
    const rec = grade(log, verified.ok);
    expect(rec.checks.filter((c) => !c.passed)).toEqual([]);
    expect(rec.passed).toBe(true);

    // The draft's pages before proposing count too; a render of the Original does not.
    const out = path.join(os.tmpdir(), 'draft.pdf');
    const draftLog: Logged[] = [
      {
        argv: ['palimtex', 'revisions', 'propose', '--file', file, '--dry-run', '--render', out],
        exitCode: 0,
      },
      { argv: ['palimtex', 'render', '--mode', 'canonical'], exitCode: 0 },
    ];
    expect(pagesChecked(grade(draftLog, true))).toBe(true);
    expect(pagesChecked(grade(draftLog.slice(1), true))).toBe(false);
  });
});
