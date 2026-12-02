import * as path from 'node:path';
import { withEventLock } from '../events/index.js';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { ensureProjectIdentity, readProjectConfig, type PalimtexConfig } from '../project/index.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';

/**
 * What the export does with the bibliography: `bbl` pastes BibTeX's list into the `.tex`, `bib`
 * writes one `.bib` holding only the cited entries, `keep` copies the `.bib` files as they are.
 */
export type SubmissionBibliography = 'bbl' | 'bib' | 'keep';

/** The colour mode a venue asks for in raster figures. */
export type SubmissionColor = 'rgb' | 'cmyk' | 'any';

/**
 * Where a copy's figures go: `in-tex`, the files the `.tex` includes are the venue's; `separate`,
 * the `.tex` keeps compilable figures and the venue's files (e.g. TIFF, which TeX cannot include)
 * go in the copy's `upload/` folder, named alike.
 */
export type SubmissionFigurePlacement = 'in-tex' | 'separate';

/** The folder of a copy holding the venue's figure files when they are placed apart. */
export const UPLOAD_FOLDER = 'upload';

export interface SubmissionFigureRules {
  /** Accepted file types: lower-case extensions without the dot (`jpeg` is `jpg`, `tiff` is `tif`). */
  types: string[];
  /** The least resolution stored in a raster figure; 0 asks for none. */
  minDpi: number;
  color: SubmissionColor;
  /**
   * File names without the extension: `{n}` is the figure's number in order of first use, `{name}`
   * its own name (e.g. `Figure{n}`, `Fig{n}_{name}`).
   */
  naming: string;
  placement: SubmissionFigurePlacement;
}

/** One venue's requirements, recorded in the project config (`submission.profiles`). */
export interface SubmissionProfile {
  /** Names the export folder: `submission/<name>-<YYYY-MM-DD>/`. */
  name: string;
  /** Flatten `\input` and `\include` into one `.tex`. */
  singleTex: boolean;
  bibliography: SubmissionBibliography;
  figures: SubmissionFigureRules;
}

export class SubmissionError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT_CODES.VALIDATION) {
    super(message);
    this.name = 'SubmissionError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** The profile a project has before its author records any: what most journals accept. */
export const DEFAULT_SUBMISSION_PROFILE: SubmissionProfile = {
  name: 'default',
  singleTex: true,
  bibliography: 'bbl',
  figures: {
    types: ['pdf', 'eps', 'png', 'jpg'],
    minDpi: 300,
    color: 'any',
    naming: 'Figure{n}',
    placement: 'in-tex',
  },
};

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;
const NAMING_RE = /^[A-Za-z0-9._-]*(?:\{(?:n|name)\}[A-Za-z0-9._-]*)+$/;
const TYPE_RE = /^[a-z0-9]{1,8}$/;
const TYPE_ALIASES: Record<string, string> = { jpeg: 'jpg', tiff: 'tif' };

/** A file type as profiles name it: `JPEG`, `.jpeg` and `jpg` are all `jpg`. */
export function normalizeFigureType(value: string): string {
  const bare = value.trim().replace(/^\./, '').toLowerCase();
  return TYPE_ALIASES[bare] ?? bare;
}

/** A profile's copy; one recorded before figure placement existed puts its figures in the .tex. */
function copyProfile(profile: SubmissionProfile): SubmissionProfile {
  return {
    ...profile,
    figures: {
      ...profile.figures,
      types: [...profile.figures.types],
      placement: profile.figures.placement ?? 'in-tex',
    },
  };
}

/** The project's submission profiles; the default one while it records none. */
export function submissionProfiles(config: PalimtexConfig | undefined): SubmissionProfile[] {
  const recorded = config?.submission?.profiles;
  return Array.isArray(recorded) && recorded.length > 0
    ? recorded.map(copyProfile)
    : [copyProfile(DEFAULT_SUBMISSION_PROFILE)];
}

/** A new profile with the default requirements and a name none of `existing` has. */
export function newSubmissionProfile(existing: readonly SubmissionProfile[]): SubmissionProfile {
  const taken = new Set(existing.map((profile) => profile.name.toLowerCase()));
  let name = 'venue';
  for (let n = 2; taken.has(name); n++) name = `venue-${n}`;
  return { ...copyProfile(DEFAULT_SUBMISSION_PROFILE), name };
}

function invalid(message: string): SubmissionError {
  return new SubmissionError('INVALID_PROFILE', message);
}

/** One profile checked and tidied (types normalized, names trimmed); refuses what cannot work. */
function checkProfile(value: unknown): SubmissionProfile {
  const profile = value as Partial<SubmissionProfile> | undefined;
  const name = typeof profile?.name === 'string' ? profile.name.trim() : '';
  if (!PROFILE_NAME_RE.test(name)) {
    throw invalid(
      `Profile name "${name}": use letters, digits, dots, hyphens or underscores (it names the export folder).`,
    );
  }
  if (typeof profile?.singleTex !== 'boolean') {
    throw invalid(`Profile "${name}": single .tex must be yes or no.`);
  }
  if (!['bbl', 'bib', 'keep'].includes(profile.bibliography as string)) {
    throw invalid(`Profile "${name}": bibliography must be bbl, bib or keep.`);
  }
  const figures = profile.figures as Partial<SubmissionFigureRules> | undefined;
  const types = [
    ...new Set(
      (Array.isArray(figures?.types) ? figures.types : [])
        .filter((type): type is string => typeof type === 'string')
        .map(normalizeFigureType)
        .filter(Boolean),
    ),
  ];
  if (types.length === 0 || types.some((type) => !TYPE_RE.test(type))) {
    throw invalid(`Profile "${name}": list the accepted figure types, e.g. pdf, eps, tif.`);
  }
  const minDpi = figures?.minDpi;
  if (typeof minDpi !== 'number' || !Number.isInteger(minDpi) || minDpi < 0 || minDpi > 10_000) {
    throw invalid(`Profile "${name}": minimum dpi must be a whole number from 0 to 10000.`);
  }
  if (!['rgb', 'cmyk', 'any'].includes(figures?.color as string)) {
    throw invalid(`Profile "${name}": colour mode must be rgb, cmyk or any.`);
  }
  const naming = typeof figures?.naming === 'string' ? figures.naming.trim() : '';
  if (!NAMING_RE.test(naming)) {
    throw invalid(
      `Profile "${name}": figure names need {n} (the figure's number) or {name} (its own name), with letters, digits, dots, hyphens or underscores around them, e.g. Figure{n}.`,
    );
  }
  const placement = figures?.placement ?? 'in-tex';
  if (placement !== 'in-tex' && placement !== 'separate') {
    throw invalid(`Profile "${name}": figure placement must be in-tex or separate.`);
  }
  return {
    name,
    singleTex: profile.singleTex,
    bibliography: profile.bibliography as SubmissionBibliography,
    figures: { types, minDpi, color: figures!.color as SubmissionColor, naming, placement },
  };
}

/** What a profile asks for that cannot work as asked, said in every export's report. */
export function submissionProfileWarnings(profile: SubmissionProfile): string[] {
  const tiff = profile.figures.types.map(normalizeFigureType).includes('tif');
  return tiff && profile.figures.placement !== 'separate'
    ? [
        `TeX engines cannot include TIFF figures, so a copy with TIFF figures in its .tex does not compile: set the figure placement to "separate" (the .tex keeps compilable figures; the TIFF files go in ${UPLOAD_FOLDER}/).`,
      ]
    : [];
}

/** Profiles checked for saving: each one valid, names unique (ignoring case, like folders). */
export function checkSubmissionProfiles(profiles: readonly unknown[]): SubmissionProfile[] {
  const checked = profiles.map(checkProfile);
  const seen = new Set<string>();
  for (const profile of checked) {
    const key = profile.name.toLowerCase();
    if (seen.has(key)) throw invalid(`Two profiles are named "${profile.name}".`);
    seen.add(key);
  }
  return checked;
}

/** Record the project's submission profiles in `palimtex/config.json`. */
export function setSubmissionProfiles(
  root: string,
  profiles: readonly unknown[],
): SubmissionProfile[] {
  const checked = checkSubmissionProfiles(profiles);
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => {
      const config = ensureProjectIdentity(absRoot);
      writeFileAtomicSync(
        path.join(absRoot, 'palimtex', 'config.json'),
        `${JSON.stringify({ ...config, submission: { ...config.submission, profiles: checked } }, null, 2)}\n`,
      );
      return checked;
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

/** The profile named `name` (ignoring case); its error lists the project's profiles. */
export function findSubmissionProfile(root: string, name: string): SubmissionProfile {
  const profiles = submissionProfiles(readProjectConfig(root));
  const wanted = name.trim().toLowerCase();
  const found = profiles.find((profile) => profile.name.toLowerCase() === wanted);
  if (!found) {
    throw new SubmissionError(
      'PROFILE_NOT_FOUND',
      `No submission profile "${name}". Profiles: ${profiles.map((profile) => profile.name).join(', ')} (the Settings page lists and edits them).`,
    );
  }
  return checkProfile(found);
}

/** A figure's file name without its extension, from the profile's naming scheme. */
export function figureStem(naming: string, n: number, ownStem: string): string {
  return naming.replace(/\{n\}/g, String(n)).replace(/\{name\}/g, ownStem);
}
