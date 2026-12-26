import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EventActor } from '../events/index.js';
import { buildTexGraph, stripComments } from '../project/index.js';
import { getProjectRootConfig, updateProjectRoot } from '../project/roots.js';
import { ReviewError, proposeRevisions } from '../revisions/index.js';
import type { Revision, RevisionBatch } from '../revisions/types.js';
import { makeOp } from '../source/ops.js';
import { readPaperText } from '../util/paper-text.js';

interface BibCommand {
  relPath: string;
  text: string;
  from: number;
  to: number;
  kind: 'bibliography' | 'addbibresource';
  args: string[];
}

const BIB_COMMAND_RE = /\\(bibliography|addbibresource)(?:\[[^\]]*\])?\{([^}]*)\}/g;

/** Uncommented `\bibliography{…}` / `\addbibresource{…}` commands across a document. */
function findBibCommands(absRoot: string, rootTex: string): BibCommand[] {
  const found: BibCommand[] = [];
  for (const file of buildTexGraph(absRoot, rootTex).files) {
    const abs = path.join(absRoot, file.relPath);
    if (!fs.existsSync(abs)) continue;
    const text = readPaperText(abs);
    let lineStart = 0;
    for (const line of text.split('\n')) {
      // Comments only cut a line short, so offsets before them are unchanged.
      for (const match of stripComments(line).matchAll(BIB_COMMAND_RE)) {
        found.push({
          relPath: file.relPath,
          text,
          from: lineStart + match.index!,
          to: lineStart + match.index! + match[0].length,
          kind: match[1] as BibCommand['kind'],
          args: match[2]!
            .split(',')
            .map((arg) => arg.trim())
            .filter(Boolean),
        });
      }
      lineStart += line.length + 1;
    }
  }
  return found;
}

/**
 * Connect `.bib` files to a root document: suggest adding them to its `\bibliography` (or a
 * new `\addbibresource` line) so LaTeX uses them once accepted, and record them in the
 * document's settings so pickers treat them as connected right away.
 */
export function connectBibliographyFiles(
  projectRoot: string,
  actor: EventActor,
  input: { rootTex: string; bibFiles: string[] },
): { batch: RevisionBatch; revisions: Revision[] } {
  const absRoot = path.resolve(projectRoot);
  const rootTex = input.rootTex.split(path.sep).join('/');
  const rootDir = path.posix.dirname(rootTex);
  const commands = findBibCommands(absRoot, rootTex);
  const target =
    commands.find((command) => command.kind === 'bibliography') ??
    commands.filter((command) => command.kind === 'addbibresource').at(-1);
  if (!target) {
    throw new ReviewError(
      'NO_BIBLIOGRAPHY_COMMAND',
      `${rootTex} has no \\bibliography or \\addbibresource to extend; add one first.`,
    );
  }
  const present = new Set(
    commands.flatMap((command) =>
      command.args.map((arg) =>
        path.posix.normalize(path.posix.join(rootDir, arg)).replace(/\.bib$/i, ''),
      ),
    ),
  );
  const toAdd = [...new Set(input.bibFiles.map((bib) => bib.split(path.sep).join('/')))].filter(
    (bib) => !present.has(bib.replace(/\.bib$/i, '')),
  );
  if (toAdd.length === 0) {
    throw new ReviewError(
      'BIBLIOGRAPHY_ALREADY_CONNECTED',
      `${input.bibFiles.join(', ')} already in ${rootTex}'s bibliography.`,
    );
  }
  const names = toAdd.map((bib) => path.posix.relative(rootDir, bib));
  const original = target.text.slice(target.from, target.to);
  const replacement =
    target.kind === 'bibliography'
      ? `\\bibliography{${[...target.args, ...names.map((n) => n.replace(/\.bib$/i, ''))].join(',')}}`
      : [original, ...names.map((name) => `\\addbibresource{${name}}`)].join(
          target.text.includes('\r\n') ? '\r\n' : '\n',
        );
  const proposed = proposeRevisions(absRoot, actor, {
    batchName: `Connect bibliography: ${names.join(', ')}`,
    origin: actor.kind === 'agent' ? 'agent_structured' : 'manual_suggesting',
    revisions: [
      {
        sourceOps: [
          makeOp(target.text, target.relPath, target.from, target.to, replacement, 'replace'),
        ],
        explanation: `Add ${toAdd.join(', ')} to ${rootTex}'s bibliography so LaTeX uses ${toAdd.length === 1 ? 'it' : 'them'}.`,
      },
    ],
  });
  const connected = getProjectRootConfig(absRoot, rootTex)?.bib ?? [];
  updateProjectRoot(absRoot, rootTex, { bib: [...new Set([...connected, ...toAdd])] });
  return proposed;
}
