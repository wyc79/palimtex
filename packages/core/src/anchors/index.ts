import { locateTextAnchor } from '../source/ops.js';
import { partition } from '../source/partition.js';
import { sha256 } from '../util/hash.js';
import { anchorSpan } from './span.js';

export { anchorSpan, type AnchorSpan } from './span.js';

export type AnchorKind = 'source_range' | 'source_block' | 'pdf_region' | 'pdf_only';

export type AnchorStatus = 'valid' | 'rebased' | 'ambiguous' | 'orphaned' | 'deleted' | 'pdf_only';

export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AnchorHistoricalPdf {
  page: number;
  rects: PdfRect[];
  pdfBuildHash?: string;
  buildId?: string;
  sourceSnapshotId?: string;
  buildPublishedAt?: string;
  createdAt?: string;
  /** Confidence of the PDF → source mapping (0 when nothing in the source was matched). */
  mappingConfidence?: number;
  /**
   * How the PDF relates to a recorded PalimTeX build: `exact` (viewer knew the build),
   * `hash_unique` (matched one build by hash), `untracked` (no build has this PDF, e.g. a
   * PDF rendered elsewhere), or `legacy_unknown` (older records, or several matches).
   */
  buildAssociation?: 'exact' | 'hash_unique' | 'untracked' | 'legacy_unknown';
  /** The PDF the comment was made on: project-relative, or absolute outside the project. */
  pdfRelPath?: string;
  /** The document the PDF is of: its root `.tex`, project-relative (main text or supplement). */
  document?: string;
  selectedText?: string;
  /** Text near a point or inside an empty region (e.g. a figure's legend or caption). */
  nearbyText?: string;
  point?: { x: number; y: number };
  isPoint?: boolean;
  /** A drawn box rather than a text selection. */
  isRegion?: boolean;
}

export interface AnchorCurrentPdf {
  page: number;
  rects: PdfRect[];
  pdfBuildHash?: string;
  pdfRelPath?: string;
  /** The document the PDF is of (recorded, or inferred later for older comments). */
  document?: string;
  point?: { x: number; y: number };
  isPoint?: boolean;
}

export interface AnchorHistorical {
  relPath?: string;
  fileId?: string;
  baseSha256?: string;
  from?: number;
  to?: number;
  quote?: string;
  prefix?: string;
  suffix?: string;
  sectionId?: string;
  astPath?: string;
  pdf?: AnchorHistoricalPdf;
}

export interface AnchorCurrent {
  relPath?: string;
  from?: number;
  to?: number;
  status: AnchorStatus;
  confidence: number;
  candidateCount?: number;
  baseSha256?: string;
  quote?: string;
  prefix?: string;
  suffix?: string;
  pdf?: AnchorCurrentPdf;
}

export interface Anchor {
  anchorId: string;
  kind: AnchorKind;
  historical: AnchorHistorical;
  current: AnchorCurrent;
}

/**
 * Find the nearest enclosing section heading/label preceding `offset` in a `.tex` file.
 */
export function findEnclosingSectionId(text: string, offset: number): string | undefined {
  const blocks = partition(text);
  let lastSection: string | undefined;
  for (const b of blocks) {
    if (b.from > offset) break;
    if (b.kind === 'heading') {
      const m = b.raw.match(/\{([^{}]+)\}/);
      if (m?.[1]) {
        lastSection = m[1].trim();
      }
    } else if (b.kind === 'command' && b.meta.latexCmd === 'label') {
      const m = b.raw.match(/\\label\s*\{([^}]+)\}/);
      if (m?.[1] && m[1].startsWith('sec:')) {
        lastSection = m[1].trim();
      }
    }
  }
  return lastSection;
}

export function createSourceAnchor(
  anchorId: string,
  relPath: string,
  text: string,
  from: number,
  to: number,
  opts: { sectionId?: string; kind?: 'source_range' | 'source_block'; fileId?: string } = {},
): Anchor {
  const clampedFrom = Math.max(0, Math.min(from, text.length));
  const clampedTo = Math.max(clampedFrom, Math.min(to, text.length));
  const quote = text.slice(clampedFrom, clampedTo);
  const prefix = text.slice(Math.max(0, clampedFrom - 40), clampedFrom);
  const suffix = text.slice(clampedTo, Math.min(text.length, clampedTo + 40));
  const sectionId = opts.sectionId ?? findEnclosingSectionId(text, clampedFrom);

  return {
    anchorId,
    kind: opts.kind ?? 'source_range',
    historical: {
      relPath,
      fileId: opts.fileId,
      baseSha256: sha256(text),
      from: clampedFrom,
      to: clampedTo,
      quote,
      prefix,
      suffix,
      sectionId,
    },
    current: {
      relPath,
      from: clampedFrom,
      to: clampedTo,
      status: 'valid',
      confidence: 1.0,
      candidateCount: 1,
      baseSha256: sha256(text),
      quote,
      prefix,
      suffix,
    },
  };
}

/**
 * Build a source anchor from 1-based line numbers (useful for CLI/terminal workflows).
 */
export function anchorFromLineRange(
  anchorId: string,
  relPath: string,
  text: string,
  startLine: number,
  endLine = startLine,
): Anchor {
  const lines = text.split(/(?<=\n)/);
  const s = Math.max(1, startLine);
  const e = Math.max(s, Math.min(endLine, Math.max(1, lines.length)));

  let offset = 0;
  let from = 0;
  let to = text.length;
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const len = lines[i]!.length;
    if (lineNo === s) from = offset;
    if (lineNo === e) {
      to = offset + len;
      break;
    }
    offset += len;
  }
  // Trim trailing newline from quote so inline edits/rebasing don't depend on trailing EOL.
  while (to > from && (text[to - 1] === '\n' || text[to - 1] === '\r')) {
    to -= 1;
  }
  return createSourceAnchor(anchorId, relPath, text, from, to, { kind: 'source_block' });
}

export function createPdfOnlyAnchor(
  anchorId: string,
  pdf: AnchorHistoricalPdf,
  opts: { sectionId?: string } = {},
): Anchor {
  const base = createPdfAnchor(anchorId, 'pdf_only', pdf);
  if (opts.sectionId) {
    base.historical.sectionId = opts.sectionId;
  }
  return base;
}

function currentPdfOf(pdf: AnchorHistoricalPdf): AnchorCurrentPdf {
  return {
    page: pdf.page,
    rects: pdf.rects,
    pdfBuildHash: pdf.pdfBuildHash,
    ...(pdf.pdfRelPath ? { pdfRelPath: pdf.pdfRelPath } : {}),
    ...(pdf.document ? { document: pdf.document } : {}),
    ...(pdf.point ? { point: pdf.point } : {}),
    ...(pdf.isPoint ? { isPoint: true } : {}),
  };
}

/**
 * Record which document's PDF a PDF anchor is on (and the PDF file, when it was not known)
 * in `anchor.current`; `anchor.historical` stays as it was made.
 */
export function withPdfDocument(
  anchor: Anchor,
  found: { document: string; pdfRelPath?: string },
): Anchor {
  const pdf = anchor.current.pdf ?? (anchor.historical.pdf && currentPdfOf(anchor.historical.pdf));
  if (!pdf) return anchor;
  const pdfRelPath = pdf.pdfRelPath ?? anchor.historical.pdf?.pdfRelPath ?? found.pdfRelPath;
  return {
    ...anchor,
    current: {
      ...anchor.current,
      pdf: { ...pdf, ...(pdfRelPath ? { pdfRelPath } : {}), document: found.document },
    },
  };
}

export function createPdfAnchor(
  anchorId: string,
  kind: 'pdf_region' | 'pdf_only',
  pdf: AnchorHistoricalPdf,
  sourceInfo?: { relPath: string; text: string; from: number; to: number; sectionId?: string },
): Anchor {
  if (kind === 'pdf_only' || !sourceInfo) {
    const historicalPdf = { ...pdf, mappingConfidence: pdf.mappingConfidence ?? 0 };
    return {
      anchorId,
      kind: 'pdf_only',
      historical: { pdf: historicalPdf },
      current: {
        status: 'pdf_only',
        // Same meaning as mappingConfidence: nothing in the source is matched.
        confidence: historicalPdf.mappingConfidence,
        pdf: currentPdfOf(pdf),
      },
    };
  }
  const base = createSourceAnchor(
    anchorId,
    sourceInfo.relPath,
    sourceInfo.text,
    sourceInfo.from,
    sourceInfo.to,
    { sectionId: sourceInfo.sectionId },
  );
  return {
    anchorId,
    kind: 'pdf_region',
    historical: {
      ...base.historical,
      pdf: { ...pdf, mappingConfidence: pdf.mappingConfidence ?? 1 },
    },
    current: {
      ...base.current,
      pdf: currentPdfOf(pdf),
    },
  };
}

/**
 * Rebase `anchor.current` against `liveText` without ever mutating `anchor.historical`.
 */
export function rebaseAnchor(anchor: Anchor, liveText: string | null): Anchor {
  if (anchor.kind === 'pdf_only') {
    return {
      ...anchor,
      current: { ...anchor.current, status: 'pdf_only' },
    };
  }

  if (liveText === null) {
    return {
      ...anchor,
      current: {
        ...anchor.current,
        status: 'deleted',
        confidence: 0,
        candidateCount: 0,
      },
    };
  }

  const { from, to, quote, prefix, suffix, relPath } = anchor.historical;
  if (from === undefined || to === undefined || quote === undefined) {
    return {
      ...anchor,
      current: {
        ...anchor.current,
        status: 'orphaned',
        confidence: 0,
        candidateCount: 0,
      },
    };
  }

  const located = locateTextAnchor(liveText, from, to, quote, prefix ?? '', suffix ?? '');
  if (located.status === 'valid' || located.status === 'rebased') {
    return {
      ...anchor,
      current: {
        ...anchor.current,
        relPath,
        from: located.from,
        to: located.to,
        status: located.status,
        confidence: located.confidence,
        candidateCount: located.candidateCount,
      },
    };
  }
  if (located.status === 'ambiguous') {
    return {
      ...anchor,
      current: {
        ...anchor.current,
        relPath,
        from: undefined,
        to: undefined,
        status: 'ambiguous',
        confidence: 0,
        candidateCount: located.candidateCount,
      },
    };
  }
  return {
    ...anchor,
    current: {
      ...anchor.current,
      relPath,
      from: undefined,
      to: undefined,
      status: 'orphaned',
      confidence: 0,
      candidateCount: 0,
    },
  };
}

/**
 * Older PDF-only records stored `current.confidence: 1` next to `mappingConfidence: 0`.
 * Read them with the single meaning used now (confidence of the source mapping).
 */
export function normalizeLegacyAnchor(anchor: Anchor): Anchor {
  if (anchor.kind !== 'pdf_only' || anchor.current.status !== 'pdf_only') return anchor;
  const confidence = anchor.historical.pdf?.mappingConfidence ?? 0;
  if (anchor.current.confidence === confidence) return anchor;
  return { ...anchor, current: { ...anchor.current, confidence } };
}

export type AnchorReliability =
  'exact' | 'mapped' | 'rebased' | 'ambiguous' | 'pdf_only' | 'orphaned' | 'deleted';

/** A compact answer to "where does this comment point?", for agents and lists. */
export interface AnchorLocation {
  reliability: AnchorReliability;
  confidence: number;
  source?: { relPath: string; from?: number; to?: number; quote?: string };
  pdf?: {
    relPath?: string;
    /** The root `.tex` of the document whose PDF it is. */
    document?: string;
    page: number;
    kind: 'text' | 'region' | 'point';
    quote?: string;
    nearbyText?: string;
    buildId?: string;
    buildAssociation?: AnchorHistoricalPdf['buildAssociation'];
    rects: PdfRect[];
  };
}

export function describeAnchorLocation(anchor: Anchor): AnchorLocation {
  const { current, historical } = anchor;
  const reliability: AnchorReliability =
    current.status === 'valid'
      ? current.confidence >= 0.999
        ? 'exact'
        : 'mapped'
      : current.status;
  const location: AnchorLocation = { reliability, confidence: current.confidence };
  const { relPath, from, to, quote } = anchorSpan(anchor);
  if (anchor.kind !== 'pdf_only' && relPath) {
    location.source = {
      relPath,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(quote ? { quote } : {}),
    };
  }
  const hp = historical.pdf;
  const pdf = current.pdf ?? hp;
  if (pdf) {
    const kind = pdf.isPoint ? 'point' : hp?.isRegion || !hp?.selectedText ? 'region' : 'text';
    const pdfRelPath = current.pdf?.pdfRelPath ?? hp?.pdfRelPath;
    const document = current.pdf?.document ?? hp?.document;
    location.pdf = {
      ...(pdfRelPath ? { relPath: pdfRelPath } : {}),
      ...(document ? { document } : {}),
      page: pdf.page,
      kind,
      ...(hp?.selectedText ? { quote: hp.selectedText } : {}),
      ...(hp?.nearbyText ? { nearbyText: hp.nearbyText } : {}),
      ...(hp?.buildId ? { buildId: hp.buildId } : {}),
      ...(hp?.buildAssociation ? { buildAssociation: hp.buildAssociation } : {}),
      rects: pdf.rects,
    };
  }
  return location;
}
