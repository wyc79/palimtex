/**
 * Proposal F: permanent Document View before/after key-sequence comparison suite.
 * Set UPDATE_KEY_SEQUENCES=1 to regenerate test/support/key-sequences.baseline.json.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { diffProjectedBlocksToSourceOps, projectLatexToDoc } from '@palimtex/webview-doc';
import {
  type BaselineFile,
  CORPUS,
  type SequenceOutcome,
  type SequenceSpec,
  buildAllSequences,
  compareOutcomes,
  formatDiffReport,
  loadBaseline,
  runSequence,
  writeBaseline,
} from './support/key-sequences.js';

const DEFAULT_BASELINE_PATH = fileURLToPath(
  new URL('./support/key-sequences.baseline.json', import.meta.url),
);

function baselinePath(): string {
  const override = process.env.KEY_SEQUENCES_BASELINE;
  return override ? path.resolve(override) : DEFAULT_BASELINE_PATH;
}

const isUpdating = (): boolean => process.env.UPDATE_KEY_SEQUENCES === '1';

const ALL_SPECS = buildAllSequences();
const collected = new Map<string, SequenceOutcome>();

const GROUP_A = new Set(['plain', 'heading', 'list', 'formats', 'math']);

const GROUPS: ReadonlyArray<{
  readonly label: string;
  readonly filter: (s: SequenceSpec) => boolean;
}> = [
  {
    label: 'Editing — curated key sequences',
    filter: (s) => s.mode === 'editing' && s.id.includes('-cur-'),
  },
  {
    label: 'Suggesting — curated key sequences',
    filter: (s) => s.mode === 'suggesting' && s.id.includes('-cur-'),
  },
  {
    label: 'Editing — seeded sequences (plain, heading, list, formats, math)',
    filter: (s) => s.mode === 'editing' && s.id.includes('-rnd-') && GROUP_A.has(s.paper),
  },
  {
    label: 'Editing — seeded sequences (citations, figure, table, preamble)',
    filter: (s) => s.mode === 'editing' && s.id.includes('-rnd-') && !GROUP_A.has(s.paper),
  },
  {
    label: 'Suggesting — seeded sequences (plain, heading, list, formats, math)',
    filter: (s) => s.mode === 'suggesting' && s.id.includes('-rnd-') && GROUP_A.has(s.paper),
  },
  {
    label: 'Suggesting — seeded sequences (citations, figure, table, preamble)',
    filter: (s) => s.mode === 'suggesting' && s.id.includes('-rnd-') && !GROUP_A.has(s.paper),
  },
];

describe('Document View key-sequence comparison (Proposal F)', () => {
  it('invented corpus papers project losslessly and have unique co-author anchors', () => {
    for (const [name, { source, coauthor }] of Object.entries(CORPUS)) {
      const proj = projectLatexToDoc(source);
      expect(diffProjectedBlocksToSourceOps(source, `${name}.tex`, proj, proj.doc), name).toEqual(
        [],
      );
      const first = source.indexOf(coauthor[0]);
      const last = source.lastIndexOf(coauthor[0]);
      expect(first, `${name}: coauthor anchor missing`).toBeGreaterThanOrEqual(0);
      expect(last, `${name}: coauthor anchor must be unique`).toBe(first);
    }
  });

  for (const group of GROUPS) {
    const specs = ALL_SPECS.filter(group.filter);
    it(`${group.label} (${specs.length} sequences)`, () => {
      const outcomes = specs.map((spec) => {
        const out = runSequence(spec);
        collected.set(spec.id, out);
        return out;
      });

      if (isUpdating()) return;

      const file = baselinePath();
      expect(fs.existsSync(file), `Baseline missing: ${file}`).toBe(true);
      const baseline = loadBaseline(file);
      const baseById = new Map(baseline.sequences.map((entry) => [entry.id, entry]));
      const baseSlice = specs
        .map((s) => baseById.get(s.id))
        .filter((x): x is SequenceOutcome => !!x);

      const diffs = compareOutcomes(baseSlice, outcomes);
      if (diffs.length > 0) {
        throw new Error(formatDiffReport(diffs, 20));
      }

      const unexpectedErrors = outcomes.filter((o) => o.error && !baseById.get(o.id)?.error);
      expect(unexpectedErrors).toEqual([]);
    });
  }

  it('baseline covers every sequence without extras or omissions', async () => {
    const ordered = ALL_SPECS.map((s) => collected.get(s.id)!);
    expect(ordered.every(Boolean)).toBe(true);

    const file = baselinePath();
    if (isUpdating()) {
      const prev: BaselineFile = fs.existsSync(file)
        ? loadBaseline(file)
        : { version: 1, sequences: [] };
      const diffs = compareOutcomes(prev.sequences, ordered);
      await writeBaseline(file, { version: 1, sequences: ordered });
      if (diffs.length === 0) {
        console.log(`UPDATE_KEY_SEQUENCES: 0 changed sequences (${ordered.length} total).`);
      } else {
        console.log(`UPDATE_KEY_SEQUENCES: ${formatDiffReport(diffs, 20)}`);
      }
      return;
    }

    const baseline = loadBaseline(file);
    const diffs = compareOutcomes(baseline.sequences, ordered);
    if (diffs.length > 0) {
      throw new Error(formatDiffReport(diffs, 20));
    }
    expect(baseline.sequences).toHaveLength(ALL_SPECS.length);
  });
});
