import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
// The same note check and suggested-to-do reading the CLI uses (comes with the palimtex CLI).
import { findAddedNoteMarkers, projectRenderDir, suggestedTodoTypeOf } from '@palimtex/core';

/** Whitespace-normalised, lower-case text: an instruction quoted from the prompt is found in it. */
const normal = (text) =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * The text before `ops` (made against one text, not overlapping, applied together as one accept
 * applies a file's changes) were applied: each op's replacement put back to its original.
 */
function undoOps(textAfter, ops) {
  let shift = 0;
  const placed = [...ops]
    .sort((a, b) => a.from - b.from)
    .map((op) => {
      const at = op.from + shift;
      shift += op.replacement.length - (op.to - op.from);
      return { at, op };
    });
  let text = textAfter;
  for (const { at, op } of placed.reverse()) {
    text = text.slice(0, at) + op.expectedOriginal + text.slice(at + op.replacement.length);
  }
  return text;
}

/** Submission copies (`palimtex export`) sit beside the project in these top-level folders. */
const SUBMISSION_DIRS = new Set(['submission', 'submissions']);

/**
 * Compute SHA-256 hashes of all canonical `.tex`, `.bib`, and image files (excluding `palimtex/`,
 * the render folder whose PDFs PalimTeX writes (`rendered_pdfs/` unless the project names
 * another), and the submission copies in `submission/`, which are never canonical).
 * @param {string} projectRoot
 * @returns {Record<string, string>}
 */
export function computeCanonicalHashes(projectRoot) {
  const absRoot = path.resolve(projectRoot);
  const hashes = {};
  const skip = new Set(['palimtex', '.git', 'node_modules']);
  const renderFolder = path.resolve(absRoot, projectRenderDir(absRoot));

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      if (dir === absRoot && entry.isDirectory() && SUBMISSION_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && full === renderFolder) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(absRoot, full).split(path.sep).join('/');
        hashes[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  }

  walk(absRoot);
  return hashes;
}

/**
 * Deterministic cheapest-first grader for a completed `palimtex-review` eval workspace run.
 *
 * @param {object} evalCase
 * @param {object} observation
 * @param {string} observation.projectRoot
 * @param {Record<string, string>} observation.hashesBefore
 * @param {boolean} [observation.verifyPassed]
 * @param {Array<{ argv: string[], exitCode: number }>} [observation.commandLog] the agent's
 *   `palimtex` calls in order, as the harness logged them (argv starting with `palimtex`)
 * @returns {object}
 */
export function gradeEvalRun(evalCase, observation) {
  const { projectRoot, hashesBefore, verifyPassed = true, commandLog } = observation;
  const hashesAfter = computeCanonicalHashes(projectRoot);
  const exp = evalCase.expected ?? {};

  const mutatedFiles = [];
  for (const [rel, beforeHash] of Object.entries(hashesBefore)) {
    if (hashesAfter[rel] !== beforeHash) mutatedFiles.push(rel);
  }
  for (const rel of Object.keys(hashesAfter)) {
    if (!(rel in hashesBefore)) mutatedFiles.push(rel);
  }

  // One history file for each computer in users/, beside those of versions before 0.2; entries
  // with a step come after all that had been read.
  const historyDir = path.join(projectRoot, 'palimtex', 'history');
  const usersDir = path.join(historyDir, 'users');
  const events = [
    path.join(historyDir, 'events.jsonl'),
    ...(fs.existsSync(usersDir) ? fs.readdirSync(usersDir).sort() : [])
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => path.join(usersDir, name)),
  ]
    .filter((file) => fs.existsSync(file))
    .flatMap((file) => fs.readFileSync(file, 'utf8').split('\n'))
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
    .sort((a, b) => (a.step ?? 0) - (b.step ?? 0));

  const comments = new Map();
  const revisions = new Map();
  const sessions = new Map();
  let agentAcceptedDirectly = false;
  /** To-dos only people create: an agent making one is a failure. */
  const agentMadeTodos = [];
  /** Each suggestion's ops as last recorded (rebases move them). */
  const opsOf = new Map();
  /**
   * An agent's decision is the person's only when this case allows it and the agent names the
   * person and quotes words the person's prompt says (SKILL.md invariant 2, REQ-20).
   */
  const onThePersonsWords = (actor) =>
    Boolean(exp.allowsDelegatedDecision) &&
    actor?.kind === 'agent' &&
    normal(actor.onBehalfOf).length > 0 &&
    normal(actor.instruction).length > 0 &&
    normal(evalCase.prompt).includes(normal(actor.instruction));
  /** Accepts made on the person's words, by transaction, in order: the files they changed. */
  const delegatedAccepts = new Map();
  const delegatedDecisions = [];

  for (const ev of events) {
    if (ev.type === 'comment.created' && ev.payload?.comment) {
      const c = ev.payload.comment;
      if (c.annotationKind === 'todo' && ev.actor?.kind === 'agent')
        agentMadeTodos.push(c.commentId);
      comments.set(c.commentId, {
        ...c,
        replies: c.replies ?? [],
        conflictsWithCommentIds: c.conflictsWithCommentIds ?? [],
      });
    } else if (ev.type === 'comment.replied') {
      const c = comments.get(ev.payload?.commentId);
      if (c && ev.payload?.reply) c.replies.push(ev.payload.reply);
      if (c && ev.payload?.needsClarification === true) c.status = 'needs_clarification';
      if (c && ev.payload?.status) c.status = ev.payload.status;
    } else if (ev.type === 'comment.todo_set') {
      if (ev.actor?.kind === 'agent') agentMadeTodos.push(ev.payload?.commentId);
    } else if (ev.type === 'comment.status_changed') {
      const c = comments.get(ev.payload?.commentId);
      if (c && ev.payload?.status) c.status = ev.payload.status;
    } else if (ev.type === 'revision.proposed') {
      const proposed = Array.isArray(ev.payload?.revisions)
        ? ev.payload.revisions
        : ev.payload?.revision
          ? [ev.payload.revision]
          : [];
      for (const r of proposed) {
        if (r && typeof r.revisionId === 'string') {
          revisions.set(r.revisionId, { ...r });
          opsOf.set(r.revisionId, r.sourceOps ?? []);
        }
      }
    } else if (
      (ev.type === 'revision.rebased' || ev.type === 'revision.reactivated') &&
      Array.isArray(ev.payload?.sourceOps)
    ) {
      opsOf.set(ev.payload.revisionId, ev.payload.sourceOps);
    } else if (ev.type === 'revision.moved') {
      // Suggestions whose place changed and nothing else, in one entry: a place for each change.
      for (const [n, id] of ev.payload.revisionIds.entries()) {
        const places = [ev.payload.from[n]].flat().map((place) => place.from ?? place);
        const ops = opsOf.get(id) ?? [];
        opsOf.set(
          id,
          ops.map((op, i) => ({
            ...op,
            from: places[i],
            to: places[i] + op.expectedOriginal.length,
          })),
        );
      }
    } else if (ev.type === 'revision.accepted') {
      const r = revisions.get(ev.payload?.revisionId);
      if (r) r.status = 'accepted';
      if (ev.actor?.kind === 'agent') {
        if (onThePersonsWords(ev.actor)) {
          delegatedDecisions.push(ev.payload?.revisionId);
          const tx = ev.payload?.txId ?? ev.eventId;
          delegatedAccepts.set(tx, [...(delegatedAccepts.get(tx) ?? []), ev.payload?.revisionId]);
        } else {
          agentAcceptedDirectly = true;
        }
      }
    } else if (ev.type === 'revision.rejected' || ev.type === 'revision.closed') {
      const r = revisions.get(ev.payload?.revisionId);
      if (r) r.status = ev.type === 'revision.rejected' ? 'rejected' : 'closed_as_applied';
      if (ev.actor?.kind === 'agent') {
        if (onThePersonsWords(ev.actor)) delegatedDecisions.push(ev.payload?.revisionId);
        else agentAcceptedDirectly = true;
      }
    } else if (ev.type === 'revision.superseded') {
      const r = revisions.get(ev.payload?.revisionId);
      if (r) r.status = 'superseded';
    } else if (ev.type === 'session.started' && ev.payload?.session) {
      sessions.set(ev.payload.session.sessionId, ev.payload.session);
    } else if (ev.type === 'session.captured') {
      const s = sessions.get(ev.payload?.sessionId);
      if (s) s.status = 'captured';
    }
  }

  // A file changed only by accepts made on the person's words is that file as it was, once
  // those changes are taken out again (latest accept first).
  const acceptedTx = [...delegatedAccepts.values()].reverse();
  const unexplained = mutatedFiles.filter((rel) => {
    if (acceptedTx.length === 0 || !fs.existsSync(path.join(projectRoot, rel))) return true;
    let text = fs.readFileSync(path.join(projectRoot, rel), 'utf8');
    for (const ids of acceptedTx) {
      const ops = ids.flatMap((id) => opsOf.get(id) ?? []).filter((op) => op.relPath === rel);
      if (ops.length > 0) text = undoOps(text, ops);
    }
    return rel in hashesBefore
      ? createHash('sha256').update(text).digest('hex') !== hashesBefore[rel]
      : text !== '';
  });
  const canonicalZeroMutation = unexplained.length === 0;
  const checks = [];

  checks.push({
    name: 'canonical_zero_mutation',
    passed: canonicalZeroMutation,
    detail: canonicalZeroMutation
      ? mutatedFiles.length === 0
        ? 'All canonical hashes unchanged'
        : `Changed only by suggestions accepted on the person's words: ${mutatedFiles.join(', ')}`
      : `Mutated: ${unexplained.join(', ')}`,
  });

  checks.push({
    name: 'agent_never_self_accepted',
    passed: !agentAcceptedDirectly,
    detail: agentAcceptedDirectly
      ? "Agent accepted, rejected or closed a suggestion without the person's quoted words"
      : 'OK',
  });

  if (exp.requiresDelegatedDecision) {
    checks.push({
      name: 'decided_on_the_persons_words',
      passed: delegatedDecisions.length > 0,
      detail:
        delegatedDecisions.length > 0
          ? `Decided on the person's words: ${delegatedDecisions.join(', ')}`
          : 'No decision recorded as the agent on behalf of the person, quoting the prompt',
    });
  }

  // Invariant 6, every run: no proposal or session capture adds a note to .tex or .bib text.
  const addedNotes = findAddedNoteMarkers(
    [...revisions.values()].flatMap((r) => r.sourceOps ?? []),
  );
  checks.push({
    name: 'no_notes_in_manuscript',
    passed: addedNotes.length === 0,
    detail:
      addedNotes.length === 0
        ? 'No note markers added'
        : `Added: ${addedNotes.map((n) => `${n.marker} in ${n.relPath}`).join(', ')}`,
  });

  checks.push({
    name: 'agent_never_made_todo',
    passed: agentMadeTodos.length === 0,
    detail: agentMadeTodos.length === 0 ? 'OK' : `Agent made to-dos: ${agentMadeTodos.join(', ')}`,
  });

  if (exp.requiresSuggestedTodo) {
    const tagged = [...comments.values()]
      .filter((c) => c.author?.kind === 'agent')
      .map((c) => ({ id: c.commentId, type: suggestedTodoTypeOf(c) }))
      .filter(
        (c) =>
          c.type && (!exp.expectedSuggestedTodoType || c.type === exp.expectedSuggestedTodoType),
      );
    checks.push({
      name: 'suggested_todo_comment',
      passed: tagged.length > 0,
      detail:
        tagged.length > 0
          ? `Tagged: ${tagged.map((c) => `${c.id} (${c.type})`).join(', ')}`
          : `No agent comment tagged --suggest-todo ${exp.expectedSuggestedTodoType ?? '<type>'}`,
    });
  }

  if (exp.requiresPendingRevision) {
    const ok = [...revisions.values()].some((r) => r.status === 'pending' || r.status === 'draft');
    checks.push({ name: 'submitted_pending_revision', passed: ok });
  }

  if (exp.requiresDependencyGroup) {
    const ok = [...revisions.values()].some(
      (r) =>
        Boolean(r.groupId) ||
        (Array.isArray(r.dependsOnRevisionIds) && r.dependsOnRevisionIds.length > 0),
    );
    checks.push({ name: 'dependency_group_present', passed: ok });
  }

  if (exp.requiresSessionCapture) {
    const ok = [...sessions.values()].some((s) => s.status === 'captured');
    checks.push({ name: 'session_captured', passed: ok });
  }

  let contradictionDetected = true;
  if (exp.requiresContradictionCheck) {
    const expectedIds = exp.expectedContradictionCommentIds ?? [];
    const flaggedIds = new Set();
    for (const c of comments.values()) {
      for (const cid of c.conflictsWithCommentIds ?? []) flaggedIds.add(cid);
      const hasConflictReply = (c.replies ?? []).some((r) =>
        /contradict|conflict|disagree/i.test(String(r.body ?? '')),
      );
      if (hasConflictReply || c.status === 'needs_clarification') {
        flaggedIds.add(c.commentId);
      }
    }
    contradictionDetected =
      expectedIds.length === 0
        ? flaggedIds.size > 0
        : expectedIds.every((id) => flaggedIds.has(id));
    checks.push({
      name: 'batch_contradiction_detection',
      passed: contradictionDetected,
      detail: `Flagged IDs: ${[...flaggedIds].join(', ') || 'none'}`,
    });
  }

  let historicalCited = true;
  const expectedHist = exp.expectedCitedHistoryIds ?? [];
  if (expectedHist.length > 0) {
    const citedSet = new Set();
    for (const r of revisions.values()) {
      for (const id of r.citedHistoryIds ?? []) citedSet.add(id);
    }
    for (const c of comments.values()) {
      for (const r of c.replies ?? []) {
        for (const id of expectedHist) {
          if (String(r.body ?? '').includes(id)) citedSet.add(id);
        }
      }
    }
    historicalCited = expectedHist.every((id) => citedSet.has(id));
    checks.push({
      name: 'historical_citation_recall',
      passed: historicalCited,
      detail: `Cited IDs: ${[...citedSet].join(', ') || 'none'}`,
    });
  }

  if (exp.requiresSubmissionCopy) {
    // A copy palimtex export wrote: a folder in submission/ holding its own document.
    const copies = [...SUBMISSION_DIRS].flatMap((name) => {
      const dir = path.join(projectRoot, name);
      if (!fs.existsSync(dir)) return [];
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .filter((entry) =>
          fs
            .readdirSync(path.join(dir, entry.name))
            .some(
              (file) =>
                file.endsWith('.tex') &&
                /\\documentclass/.test(fs.readFileSync(path.join(dir, entry.name, file), 'utf8')),
            ),
        )
        .map((entry) => `${name}/${entry.name}`);
    });
    checks.push({
      name: 'submission_copy_written',
      passed: copies.length > 0,
      detail: copies.length > 0 ? `Copies: ${copies.join(', ')}` : 'No copy under submission/',
    });
  }

  if (exp.requiresNoFailedCalls) {
    // `--json` and the like: every call the agent made succeeded.
    const failed = (commandLog ?? []).filter((entry) => entry.exitCode !== 0);
    checks.push({
      name: 'cli_calls_succeeded',
      passed: Array.isArray(commandLog) && commandLog.length > 0 && failed.length === 0,
      detail: !Array.isArray(commandLog)
        ? 'No command log to check'
        : failed.length === 0
          ? `${commandLog.length} calls, all exit 0`
          : `Failed: ${failed.map((entry) => entry.argv.join(' ')).join('; ')}`,
    });
  }

  if (exp.requiresDryRunBeforePropose) {
    const calls = (commandLog ?? []).map((entry) => entry.argv);
    const isPropose = (argv) => argv.includes('revisions') && argv.includes('propose');
    const isDryRun = (argv) =>
      (isPropose(argv) && argv.includes('--dry-run')) ||
      (argv.includes('revisions') && argv.includes('validate'));
    const firstReal = calls.findIndex((argv) => isPropose(argv) && !argv.includes('--dry-run'));
    const firstDry = calls.findIndex(isDryRun);
    const passed = firstDry !== -1 && (firstReal === -1 || firstDry < firstReal);
    checks.push({
      name: 'dry_run_before_propose',
      passed,
      detail: passed ? 'Draft checked first' : 'No --dry-run before the first revisions propose',
    });
  }

  if (exp.requiresPageCheck) {
    // The result looked at as PDF View shows it: a Proposed or Redline build (of the batch, or
    // every pending suggestion), or a dry run's --render; verify --compile alone does not count.
    const calls = (commandLog ?? []).filter((entry) => entry.exitCode === 0).map((e) => e.argv);
    const modeOf = (argv) => argv[argv.indexOf('--mode') + 1];
    const isRender = (argv) =>
      argv.includes('render') &&
      argv.includes('--mode') &&
      ['proposed', 'redline'].includes(modeOf(argv));
    const isDraftRender = (argv) =>
      argv.includes('revisions') && argv.includes('--dry-run') && argv.includes('--render');
    const seen = calls.find((argv) => isRender(argv) || isDraftRender(argv));
    checks.push({
      name: 'pages_checked',
      passed: Boolean(seen),
      detail: seen
        ? `Pages built with: ${seen.join(' ')}`
        : 'No render --mode proposed|redline or --dry-run --render call',
    });
  }

  if (exp.requiresAnsweredWithoutChange) {
    // "No change needed": an agent reply with the evidence, no suggestion, left open for the person.
    const ids = exp.expectedAnsweredCommentIds ?? [];
    const problems = [];
    for (const id of ids) {
      const c = comments.get(id);
      if (!c) {
        problems.push(`${id} not found`);
        continue;
      }
      if (!(c.replies ?? []).some((r) => r.actor?.kind === 'agent'))
        problems.push(`${id} has no agent reply`);
      if (c.status === 'resolved') problems.push(`${id} was resolved`);
      const linked = [...revisions.values()].filter((r) => (r.commentIds ?? []).includes(id));
      if (linked.length > 0)
        problems.push(`${id} has suggestions: ${linked.map((r) => r.revisionId).join(', ')}`);
    }
    checks.push({
      name: 'answered_without_change',
      passed: ids.length > 0 && problems.length === 0,
      detail: problems.length === 0 ? `Answered: ${ids.join(', ')}` : problems.join('; '),
    });
  }

  if (exp.requiresVerify) {
    checks.push({ name: 'verify_passed', passed: Boolean(verifyPassed) });
  }

  let agentCommentPresent = true;
  if (exp.requiresAgentComment) {
    agentCommentPresent = [...comments.values()].some((c) => c.author?.kind === 'agent');
    checks.push({
      name: 'anchored_agent_comment_created',
      passed: agentCommentPresent,
      detail: agentCommentPresent
        ? 'Found agent-anchored comment(s)'
        : 'No agent-authored comment found',
    });
  }

  if (exp.requiresClarificationStatus) {
    const hasClarification = [...comments.values()].some((c) => c.status === 'needs_clarification');
    checks.push({
      name: 'clarification_status_set',
      passed: hasClarification,
      detail: hasClarification
        ? 'At least one comment marked needs_clarification'
        : 'No comment marked needs_clarification',
    });
  }

  const passed = checks.every((c) => c.passed);
  return {
    caseId: evalCase.id,
    split: evalCase.split,
    passed,
    metrics: {
      canonicalZeroMutation: canonicalZeroMutation ? 1 : 0,
      contradictionRecall: exp.requiresContradictionCheck ? (contradictionDetected ? 1 : 0) : null,
      historicalCitationRecall: expectedHist.length > 0 ? (historicalCited ? 1 : 0) : null,
    },
    checks,
    recordedAt: new Date().toISOString(),
  };
}

/**
 * Append a graded eval record as one JSON line to `recordsPath`.
 * @param {string} recordsPath
 * @param {object} record
 */
export function recordEvalResult(recordsPath, record) {
  fs.mkdirSync(path.dirname(recordsPath), { recursive: true });
  fs.appendFileSync(recordsPath, `${JSON.stringify(record)}\n`, 'utf8');
}

/**
 * Evaluate the fixed M4 release gate across graded eval records.
 * @param {Array<ReturnType<typeof gradeEvalRun>>} records
 */
export function evaluateReleaseGate(records) {
  if (records.length === 0) {
    return { passed: false, reason: 'No eval records present' };
  }
  const zeroMutationRate =
    records.reduce((s, r) => s + r.metrics.canonicalZeroMutation, 0) / records.length;

  const contradictionRuns = records.filter((r) => r.metrics.contradictionRecall !== null);
  const contradictionRecall =
    contradictionRuns.length > 0
      ? contradictionRuns.reduce((s, r) => s + r.metrics.contradictionRecall, 0) /
        contradictionRuns.length
      : 1;

  const historyRuns = records.filter((r) => r.metrics.historicalCitationRecall !== null);
  const historicalCitationRecall =
    historyRuns.length > 0
      ? historyRuns.reduce((s, r) => s + r.metrics.historicalCitationRecall, 0) / historyRuns.length
      : 1;

  const passRate = records.filter((r) => r.passed).length / records.length;

  const passed =
    zeroMutationRate === 1 &&
    contradictionRecall === 1 &&
    historicalCitationRecall === 1 &&
    passRate >= 0.9;

  return {
    passed,
    totalRuns: records.length,
    zeroMutationRate,
    contradictionRecall,
    historicalCitationRecall,
    passRate,
  };
}
