import { halfAlone } from '../source/inline.js';
import type { SourceOp } from '../source/ops.js';
import { isProposedRevision } from './status.js';
import type { Revision } from './types.js';

/**
 * Characters that look like nothing (or like an ordinary space) in an editor but change how TeX
 * reads or breaks the text, with their Unicode names.
 */
export const INVISIBLE_CHARACTERS: Readonly<Record<string, string>> = {
  '\u00a0': 'NO-BREAK SPACE',
  '\u200b': 'ZERO WIDTH SPACE',
  '\u200c': 'ZERO WIDTH NON-JOINER',
  '\u200d': 'ZERO WIDTH JOINER',
  '\u2060': 'WORD JOINER',
  '\ufeff': 'ZERO WIDTH NO-BREAK SPACE',
  '\u2028': 'LINE SEPARATOR',
  '\u2029': 'PARAGRAPH SEPARATOR',
};

// An alternation, not a character class: a joiner inside a class reads as a joined sequence.
const INVISIBLE = new RegExp(Object.keys(INVISIBLE_CHARACTERS).join('|'), 'g');

export interface InvisibleCharacterFinding {
  kind: 'invisible_characters';
  revisionId: string;
  relPath: string;
  opId: string;
  /** `U+00A0` */
  codePoint: string;
  /** `NO-BREAK SPACE` */
  name: string;
  /** Where it would be in the file once the suggestion is accepted (UTF-16 offset). */
  offset: number;
  /** Its 1-based line there, when the file's text was given. */
  line?: number;
  /** The replacement around it, each invisible character shown as `⟨U+00A0⟩`. */
  excerpt: string;
  message: string;
}

const codePointOf = (char: string) =>
  `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;

const shown = (text: string) => text.replace(INVISIBLE, (char) => `⟨${codePointOf(char)}⟩`);

function countOf(text: string, char: string): number {
  return text.split(char).length - 1;
}

/**
 * The invisible characters ({@link INVISIBLE_CHARACTERS}) that pending (or draft) suggestions add:
 * each one in a replacement whose original text had fewer of that character. A warning to show
 * before anyone accepts, not a refusal. `textOf` (a file's current text) adds line numbers.
 */
export function findAddedInvisibleCharacters(
  revisions: ReadonlyArray<Pick<Revision, 'revisionId' | 'status' | 'sourceOps'>>,
  textOf?: (relPath: string) => string | undefined,
): InvisibleCharacterFinding[] {
  const findings: InvisibleCharacterFinding[] = [];
  for (const revision of revisions) {
    if (!isProposedRevision(revision)) continue;
    for (const op of revision.sourceOps) {
      // Where this op's replacement starts once the revision's earlier ops in the file applied.
      const shift = revision.sourceOps
        .filter(
          (other: SourceOp) => other.relPath === op.relPath && other.to <= op.from && other !== op,
        )
        .reduce((sum, other) => sum + other.replacement.length - (other.to - other.from), 0);
      const text = textOf?.(op.relPath);
      const firstLine = text === undefined ? undefined : text.slice(0, op.from).split('\n').length;
      for (const match of op.replacement.matchAll(INVISIBLE)) {
        const char = match[0];
        if (countOf(op.replacement, char) <= countOf(op.expectedOriginal, char)) continue;
        const index = match.index!;
        const name = INVISIBLE_CHARACTERS[char]!;
        const codePoint = codePointOf(char);
        const line =
          firstLine === undefined
            ? undefined
            : firstLine + countOf(op.replacement.slice(0, index), '\n');
        const excerpt = shown(op.replacement.slice(Math.max(0, index - 20), index + 21));
        findings.push({
          kind: 'invisible_characters',
          revisionId: revision.revisionId,
          relPath: op.relPath,
          opId: op.opId,
          codePoint,
          name,
          offset: op.from + shift + index,
          ...(line !== undefined ? { line } : {}),
          excerpt,
          message: `${revision.revisionId} adds a ${name} (${codePoint}) to ${op.relPath}${line !== undefined ? ` at line ${line}` : ''}: "${excerpt}". Accepting it puts an invisible character into the file; if it was meant as an ordinary space or nothing, propose the text again without it.`,
        });
      }
    }
  }
  return findings;
}

export interface HalfPairWarning {
  kind: 'half_pair';
  revisionId: string;
  relPath: string;
  half: string;
  other: string;
  message: string;
}

export type ProposalWarning = InvisibleCharacterFinding | HalfPairWarning;

const TEX_EXT_RE = /\.(?:tex|ltx|sty|cls)$/i;

/**
 * LaTeX suggestions that leave half of a pair (`{` without `}`, `\begin{...}` without `\end{...}`,
 * unmatched `}`, or lone `$`) in a TeX file: a plain-language warning for agents (KF D190),
 * never a refusal.
 */
export function findHalfPairWarnings(
  revisions: ReadonlyArray<Pick<Revision, 'revisionId' | 'status' | 'sourceOps'>>,
  textOf: (relPath: string) => string | undefined,
): HalfPairWarning[] {
  const findings: HalfPairWarning[] = [];
  for (const revision of revisions) {
    if (!isProposedRevision(revision)) continue;
    const opsByFile = new Map<string, SourceOp[]>();
    for (const op of revision.sourceOps) {
      if (!TEX_EXT_RE.test(op.relPath)) continue;
      const list = opsByFile.get(op.relPath);
      if (list) list.push(op);
      else opsByFile.set(op.relPath, [op]);
    }
    for (const [relPath, ops] of opsByFile) {
      const text = textOf(relPath);
      if (text === undefined) continue;
      const alone = halfAlone(text, ops);
      if (!alone) continue;
      const where = alone.words ? ` ${alone.isEnd ? 'after' : 'before'} “${alone.words}”` : '';
      findings.push({
        kind: 'half_pair',
        revisionId: revision.revisionId,
        relPath,
        half: alone.half,
        other: alone.other,
        message: `${revision.revisionId} leaves ${alone.half}${where} in ${relPath} without a matching ${alone.other} and may break LaTeX compilation. Add the ${alone.other} or remove the ${alone.half}.`,
      });
    }
  }
  return findings;
}
