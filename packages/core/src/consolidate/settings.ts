import * as fs from 'node:fs';
import * as path from 'node:path';
import { type PalimtexConfig, readDecisionRule, retentionSettings } from '../project/index.js';
import type { ProjectRootConfig } from '../project/roots.js';
import { type SubmissionProfile, submissionProfiles } from '../submission/profiles.js';
import { canonicalJson } from '../util/canonical-json.js';
import { slugOf } from './history.js';

/**
 * The outer project's settings once an inner PalimTeX folder is part of it: its documents are
 * added, and where the two folders' rules differ the one that keeps more, or allows less, holds
 * for both, so the merge neither lets a version go nor lets an agent decide where it could not.
 */
export interface MergedSettings {
  config: PalimtexConfig;
  /** What changed for the outer project, a line each, for people. */
  changes: string[];
  /** Agents may decide nothing any more, and no person chose that for the inner folder either. */
  turnedOffUnasked?: true;
}

export function mergeSettings(
  outer: PalimtexConfig,
  inner: PalimtexConfig | undefined,
  folder: string,
  outerRoot: string,
): MergedSettings {
  const config: PalimtexConfig = { ...outer };
  const changes: string[] = [];
  if (outer.historyMode !== 'per-user') {
    config.historyMode = 'per-user';
    changes.push(
      'Each person’s new comments are kept in a file of their own, and their numbers carry the person’s name.',
    );
  }
  if (!inner) return { config, changes };

  addDocuments(config, inner, folder, outerRoot, changes);
  keepAsMuch(config, inner, folder, outerRoot, changes);
  const { rule, byPalimtex } = readDecisionRule(path.join(outerRoot, folder));
  let turnedOffUnasked = false;
  if (rule !== 'allowed' && outer.review?.delegatedDecisions !== 'off') {
    config.review = { ...outer.review, delegatedDecisions: 'off' };
    turnedOffUnasked = rule !== 'off' || byPalimtex !== undefined;
    changes.push(
      `Agents may not accept or reject in this project any more, ${
        !turnedOffUnasked
          ? `as it was set for ${folder}/`
          : `as the settings of ${folder}/ do not tell whether they may there`
      }.`,
    );
  }
  addProfiles(config, inner, folder, changes);
  return { config, changes, ...(turnedOffUnasked ? { turnedOffUnasked } : {}) };
}

function addDocuments(
  config: PalimtexConfig,
  inner: PalimtexConfig,
  folder: string,
  outerRoot: string,
  changes: string[],
): void {
  const mine: ProjectRootConfig[] = config.roots?.length
    ? config.roots
    : [{ path: config.rootTex, role: 'main' }];
  const theirs: ProjectRootConfig[] = inner.roots?.length
    ? inner.roots
    : [{ path: inner.rootTex, role: 'main' }];
  const known = new Set(mine.map((root) => root.path));
  const added = theirs
    .map((root) => ({
      ...root,
      path: path.posix.join(folder, root.path),
      ...(root.bib ? { bib: root.bib.map((bib) => path.posix.join(folder, bib)) } : {}),
    }))
    .filter((root) => !known.has(root.path) && fs.existsSync(path.join(outerRoot, root.path)));
  if (added.length === 0) return;
  config.roots = [...mine, ...added];
  for (const root of added) changes.push(`${root.path} is a document of this project now.`);
}

function keepAsMuch(
  config: PalimtexConfig,
  inner: PalimtexConfig,
  folder: string,
  outerRoot: string,
  changes: string[],
): void {
  const mine = retentionSettings(outerRoot, config);
  const theirs = retentionSettings(path.join(outerRoot, folder), inner);
  const merged = {
    ...mine,
    recentBuilds: Math.max(mine.recentBuilds, theirs.recentBuilds),
    dailyCanonicalDays: Math.max(mine.dailyCanonicalDays, theirs.dailyCanonicalDays),
    dailyTextVersionDays: Math.max(mine.dailyTextVersionDays, theirs.dailyTextVersionDays),
    // PDFs from before then keep the older one-per-day rule; without a date all of them do.
    dailyCanonicalBefore: [mine, theirs]
      .map((rules) => rules.dailyCanonicalBefore ?? new Date().toISOString())
      .sort()
      .at(-1)!,
    cleanup: theirs.cleanup === 'manual' ? theirs.cleanup : mine.cleanup,
    // Lost in either folder: a cleanup waits until a person has set them.
    ...(theirs.madeAnew ? { madeAnew: theirs.madeAnew } : {}),
  };
  const as = `as in ${folder}/`;
  if (merged.recentBuilds !== mine.recentBuilds) {
    changes.push(
      `The last ${merged.recentBuilds} PDFs of each document are kept, ${as} (it was ${mine.recentBuilds}).`,
    );
  }
  if (merged.dailyTextVersionDays !== mine.dailyTextVersionDays) {
    changes.push(
      `A text version of each day is kept for ${merged.dailyTextVersionDays} days, ${as} (it was ${mine.dailyTextVersionDays}).`,
    );
  }
  if (merged.cleanup !== mine.cleanup) {
    changes.push(
      `Old PDFs are removed only when you ask for it, ${as} (it was after each render).`,
    );
  }
  if (canonicalJson(merged) !== canonicalJson(mine)) config.retention = merged;
}

function addProfiles(
  config: PalimtexConfig,
  inner: PalimtexConfig,
  folder: string,
  changes: string[],
): void {
  // The usual profile is this project's too until it records others.
  const mine = submissionProfiles(config);
  const names = new Set(mine.map((profile) => profile.name));
  const added: SubmissionProfile[] = [];
  for (const profile of inner.submission?.profiles ?? []) {
    if (mine.some((item) => canonicalJson(item) === canonicalJson(profile))) continue;
    let { name } = profile;
    if (names.has(name)) {
      // Profile names are plain letters: they name the export folder.
      const slug = slugOf(folder).replace(/[^A-Za-z0-9._-]+/g, '');
      name = `${name.slice(0, 25)}-${slug.slice(-30) || 'merged'}`;
      if (names.has(name)) continue;
      changes.push(
        `The submission profile ${profile.name} of ${folder}/ is called ${name} here, as this project has another ${profile.name}.`,
      );
    }
    names.add(name);
    added.push({ ...profile, name });
  }
  if (added.length > 0) config.submission = { ...config.submission, profiles: [...mine, ...added] };
}
