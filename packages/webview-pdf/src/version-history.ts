import { plural } from '@palimtex/core/browser';
import type {
  PdfCheckpoint,
  PdfHistoryBuild,
  PdfMode,
  PdfTextVersion,
  PdfVersionStatus,
} from './protocol.js';

export interface PdfHistoryRow {
  buildId: string;
  timeLabel: string;
  badges: string[];
  annotationLabel?: string;
  protectionTitle?: string;
  pinned: boolean;
  /** The PDF of a checkpoint (kept until the checkpoint is deleted). */
  checkpoint: boolean;
  /** False when the archived PDF is missing, corrupt, or removed by cleanup and deleted since. */
  openable: boolean;
  /** What Redline against this version sends: an Original or Proposed build's ID. */
  redlineAgainst?: string;
}

export interface PdfHistoryGroup {
  /** UTC date, `YYYY-MM-DD`. */
  dateKey: string;
  label: string;
  rows: PdfHistoryRow[];
}

export interface PdfVersionBanner {
  tone: 'none' | 'info' | 'warn' | 'error';
  message: string;
  action?: 'openLatest' | 'recompile' | 'history';
}

/** Protection reasons that come from review relationships rather than retention policy. */
const RELATIONSHIP_PROTECTION: Record<string, string> = {
  annotation: 'annotations',
  revision: 'revisions',
  review_evidence: 'review evidence',
};

const UNAVAILABLE_LABEL: Record<string, string> = {
  missing: 'Missing',
  corrupt: 'Corrupt',
  removed: 'Removed',
};

/** A cleanup removed it less than about a month ago. */
const HELD_LABEL = 'Removed, can still be opened';

function utcDateKey(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

function utcTimeLabel(iso: string): string {
  return `${new Date(iso).toISOString().slice(11, 16)} UTC`;
}

function formatUtc(iso: string): string {
  return `${utcDateKey(iso)} ${utcTimeLabel(iso)}`;
}

function toRow(build: PdfHistoryBuild): PdfHistoryRow {
  const badges = [build.isLatest ? 'Latest' : 'Archived'];
  if (build.rebuiltFrom) badges.push('Rebuilt');
  if (build.against) badges.push(`vs ${build.against}`);
  if (build.pinned) badges.push('Pinned');
  const checkpoint = build.protectedBy.includes('checkpoint');
  if (checkpoint) badges.push('Checkpoint');
  const relationships = build.protectedBy
    .map((kind) => RELATIONSHIP_PROTECTION[kind])
    .filter((label): label is string => Boolean(label));
  if (relationships.length > 0 && !build.pinned) badges.push('Protected');
  const isOpenable = build.availability === 'available' || build.isHeld === true;
  const unavailable = build.isHeld ? HELD_LABEL : UNAVAILABLE_LABEL[build.availability];
  if (unavailable) badges.push(unavailable);
  return {
    buildId: build.buildId,
    timeLabel: utcTimeLabel(build.publishedAt),
    badges,
    ...(build.annotationCount > 0
      ? {
          annotationLabel: plural(build.annotationCount, 'note'),
        }
      : {}),
    ...(relationships.length > 0 || build.rebuiltFrom || build.against
      ? {
          protectionTitle: [
            build.rebuiltFrom ? `Rebuilt from the text version of ${build.rebuiltFrom}` : '',
            build.against ? `Redline of the text against ${build.against}` : '',
            relationships.length > 0
              ? `Kept by cleanup because of linked ${relationships.join(', ')}`
              : '',
          ]
            .filter(Boolean)
            .join('. '),
        }
      : {}),
    pinned: build.pinned,
    checkpoint,
    openable: isOpenable,
    // A Redline's text is itself a comparison: only Original and Proposed builds are compared with.
    ...(build.buildType !== 'redline' && isOpenable ? { redlineAgainst: build.buildId } : {}),
  };
}

/** Group a stream's builds by UTC publication date, newest first. */
export function groupPdfBuildHistory(
  builds: readonly PdfHistoryBuild[],
  now: string | Date,
): PdfHistoryGroup[] {
  const nowMs = new Date(now).getTime();
  const today = utcDateKey(new Date(nowMs).toISOString());
  const yesterday = utcDateKey(new Date(nowMs - 86_400_000).toISOString());
  const groups = new Map<string, PdfHistoryGroup>();
  const sorted = [...builds].sort(
    (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
  );
  for (const build of sorted) {
    const dateKey = utcDateKey(build.publishedAt);
    let group = groups.get(dateKey);
    if (!group) {
      const label = dateKey === today ? 'Today' : dateKey === yesterday ? 'Yesterday' : dateKey;
      group = { dateKey, label, rows: [] };
      groups.set(dateKey, group);
    }
    group.rows.push(toRow(build));
  }
  return [...groups.values()];
}

export interface PdfTextVersionRow {
  snapshotId: string;
  date: string;
  /** Today, Yesterday, or the day. */
  label: string;
}

/** The document's daily text versions as History lists them, newest first. */
export function textVersionRows(
  versions: readonly PdfTextVersion[],
  now: string | Date,
): PdfTextVersionRow[] {
  const at = new Date(now);
  const today = localDay(at);
  const yesterday = localDay(new Date(at.getFullYear(), at.getMonth(), at.getDate() - 1));
  return [...versions]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((version) => ({
      snapshotId: version.snapshotId,
      date: version.date,
      label:
        version.date === today ? 'Today' : version.date === yesterday ? 'Yesterday' : version.date,
    }));
}

export interface PdfCheckpointRow {
  checkpointId: string;
  name: string;
  /** Today, Yesterday, or the local day it was made. */
  dayLabel: string;
  badges: string[];
  /** Why there is no PDF to open yet ('' when there is one). */
  pdfLabel: string;
  /** Its Original PDF can be opened. */
  openable: boolean;
  buildId?: string;
  snapshotId: string;
  /** Its name and note. */
  title: string;
  /** What Redline against this version sends: the checkpoint's ID. */
  redlineAgainst: string;
}

const PDF_LABELS: Record<PdfCheckpoint['pdf'], string> = {
  ready: '',
  pending: 'Building its PDF…',
  failed: 'Its PDF could not be built',
  missing: 'Its PDF is missing',
  none: 'Text only',
};

function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** The document's checkpoints as History lists them, newest first. */
export function checkpointRows(
  checkpoints: readonly PdfCheckpoint[],
  now: string | Date,
): PdfCheckpointRow[] {
  const at = new Date(now);
  const today = localDay(at);
  const yesterday = localDay(new Date(at.getFullYear(), at.getMonth(), at.getDate() - 1));
  return [...checkpoints]
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || b.checkpointId.localeCompare(a.checkpointId),
    )
    .map((checkpoint) => {
      const day = localDay(new Date(checkpoint.createdAt));
      return {
        checkpointId: checkpoint.checkpointId,
        name: checkpoint.name,
        dayLabel: day === today ? 'Today' : day === yesterday ? 'Yesterday' : day,
        badges: checkpoint.kind === 'automatic' ? ['Automatic'] : [],
        pdfLabel: PDF_LABELS[checkpoint.pdf],
        openable: checkpoint.pdf === 'ready' && Boolean(checkpoint.buildId),
        ...(checkpoint.buildId ? { buildId: checkpoint.buildId } : {}),
        snapshotId: checkpoint.snapshotId,
        title: [checkpoint.name, checkpoint.note].filter(Boolean).join('\n'),
        redlineAgainst: checkpoint.checkpointId,
      };
    });
}

/**
 * One primary banner for the displayed build, by priority: unavailable artifacts, archived
 * (a newer build exists), outdated (sources or proposals changed), a Proposed PDF without a
 * suggestion in it (KF D84), then current (no banner).
 */
export function describePdfVersionStatus(status: PdfVersionStatus): PdfVersionBanner {
  if (status.artifactAvailability !== 'available') {
    return {
      tone: 'error',
      message: `The PDF files for this build (${formatUtc(status.publishedAt)}) are ${status.artifactAvailability}; its history and notes are kept.`,
      action: status.isLatestForStream ? 'recompile' : 'openLatest',
    };
  }
  if (status.against) {
    return {
      tone: 'info',
      message:
        `Redline of the text against ${status.against}, built ${formatUtc(status.publishedAt)}.` +
        (status.matchesCurrentSource ? '' : ' The text has changed since.'),
      ...(status.isLatestForStream ? {} : { action: 'openLatest' as const }),
    };
  }
  if (!status.isLatestForStream && status.rebuiltFrom) {
    return {
      tone: 'info',
      message: `Viewing the text version of ${status.rebuiltFrom}, rebuilt ${formatUtc(status.publishedAt)}. The latest PDF is unchanged.`,
      action: 'openLatest',
    };
  }
  if (!status.isLatestForStream) {
    return {
      tone: 'info',
      message: `Viewing an archived PDF from ${formatUtc(status.publishedAt)}. Newer builds won't replace it until you open the latest.`,
      action: 'openLatest',
    };
  }
  if (!status.matchesCurrentSource) {
    return {
      tone: 'warn',
      message: 'This PDF is outdated: the source or pending proposals changed since it was built.',
      action: 'recompile',
    };
  }
  if (status.suggestions === 0) {
    return {
      tone: 'info',
      message: 'This PDF has no suggestions in it, so it is the same as the Original.',
      action: 'history',
    };
  }
  return { tone: 'none', message: '' };
}

/** Make Original… in the toolbar: whether it is shown, whether it can be clicked, and why. */
export interface MakeOriginalButton {
  shown: boolean;
  enabled: boolean;
  title: string;
  /** The Proposed build it acts on. */
  buildId?: string;
}

/**
 * Make Original… is shown on a document's Proposed PDF (not an earlier version's), and can be
 * clicked only while that PDF shows the files and suggestions as they are (else it would not show
 * what is accepted), has a suggestion in it, and its file is there.
 */
export function describeMakeOriginal(
  state: {
    enabled: boolean;
    mode: PdfMode;
    displayedBuildId?: string;
    status?: PdfVersionStatus;
  } | null,
): MakeOriginalButton {
  // Not tied to History (`enabled`): a PDF opened from the Explorer has none, yet the host
  // sends the status of the Proposed PDF it shows.
  const status = state?.status;
  if (
    !state ||
    state.mode !== 'proposed' ||
    !status ||
    status.buildId !== state.displayedBuildId ||
    status.against ||
    status.rebuiltFrom
  ) {
    return { shown: false, enabled: false, title: '' };
  }
  const off = (title: string): MakeOriginalButton => ({
    shown: true,
    enabled: false,
    title,
    buildId: status.buildId,
  });
  if (status.artifactAvailability !== 'available') {
    return off('The file of this Proposed PDF is gone: recompile it first.');
  }
  if (!status.matchesCurrentSource) {
    return off(
      'This Proposed PDF no longer shows the files and suggestions as they are: recompile it first, so it shows what would be accepted.',
    );
  }
  if (status.suggestions === 0) {
    return off('This Proposed PDF has no suggestion in it: it is the same as the Original.');
  }
  return {
    shown: true,
    enabled: true,
    title: `Accept ${status.suggestions === undefined ? 'the suggestions' : `the ${plural(status.suggestions, 'suggestion')}`} in this PDF and make it the newest Original: your .tex files change to match it. Asks first.`,
    buildId: status.buildId,
  };
}
