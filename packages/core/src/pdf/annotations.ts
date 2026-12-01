import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
} from 'pdf-lib';
import type { PdfRect } from '../anchors/index.js';
import type { EventActor, HistoryMode } from '../events/index.js';
import {
  type Comment,
  type ExternalPdfAnnotationProvenance,
  type ExternalPdfAnnotationSubtype,
  createComment,
  readCurrentState,
} from '../revisions/index.js';
import { canonicalJson } from '../util/canonical-json.js';
import { sha256 } from '../util/hash.js';
import { anchorPdfSelectionToSource, buildTexProcessEnv } from './synctex.js';
import {
  type PdfTextItem,
  filterLinenoMarginItems,
  normalizePdfSelectionText,
  orderColumnAwareItems,
} from './text-utils.js';

const SUPPORTED_SUBTYPES = new Set<ExternalPdfAnnotationSubtype>([
  'Text',
  'Highlight',
  'StrikeOut',
  'Underline',
  'FreeText',
]);

export interface ParsedExternalAnnotation {
  page: number;
  pageWidth: number;
  pageHeight: number;
  subtype: ExternalPdfAnnotationSubtype;
  externalAnnotationId: string;
  externalAuthor?: string;
  externalTimestamp?: string;
  contents: string;
  quotedText?: string;
  rects: PdfRect[];
  replies: Array<{ author?: string; timestamp?: string; contents: string }>;
  fingerprint: string;
}

export interface ParseExternalPdfAnnotationsOptions {
  /** Optional text-item extractor override (for deterministic unit tests or custom viewers). */
  extractPageTextItems?: (pageNumber: number) => Promise<PdfTextItem[]> | PdfTextItem[];
  /** Optional path to PDF on disk (enables `pdftotext -bbox-layout` fallback). */
  pdfPath?: string;
}

/**
 * Parse PDF date strings (`D:YYYYMMDDHHmmSSOHH'mm'`) into ISO-8601 UTC strings.
 */
export function parsePdfDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const m = trimmed.match(
    /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([Zz])|([+-])(\d{2})'?(\d{2})?'?)?$/,
  );
  if (!m) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
  }
  const year = Number.parseInt(m[1]!, 10);
  const month = Number.parseInt(m[2] ?? '01', 10);
  const day = Number.parseInt(m[3] ?? '01', 10);
  const hour = Number.parseInt(m[4] ?? '00', 10);
  const min = Number.parseInt(m[5] ?? '00', 10);
  const sec = Number.parseInt(m[6] ?? '00', 10);

  let utcMs = Date.UTC(year, Math.max(0, month - 1), day, hour, min, sec);
  const sign = m[8];
  if (sign === '+' || sign === '-') {
    const tzH = Number.parseInt(m[9] ?? '00', 10);
    const tzM = Number.parseInt(m[10] ?? '00', 10);
    const offsetMs = (tzH * 60 + tzM) * 60_000;
    utcMs += sign === '+' ? -offsetMs : offsetMs;
  }
  const d = new Date(utcMs);
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}

export function decodePdfTextObject(obj: unknown): string | undefined {
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    try {
      const decoded = obj.decodeText();
      return decoded.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function readNumberArray(obj: unknown): number[] {
  if (!(obj instanceof PDFArray)) return [];
  const nums: number[] = [];
  for (let i = 0; i < obj.size(); i++) {
    const val = obj.get(i);
    if (val instanceof PDFNumber) {
      nums.push(val.asNumber());
    }
  }
  return nums;
}

export function pdfBottomRectToTopLeft(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  pageHeight: number,
): PdfRect {
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  return {
    x: Number(minX.toFixed(2)),
    y: Number(Math.max(0, pageHeight - maxY).toFixed(2)),
    w: Number(Math.max(1, maxX - minX).toFixed(2)),
    h: Number(Math.max(1, maxY - minY).toFixed(2)),
  };
}

export function quadPointsToTopLeftRects(quads: number[], pageHeight: number): PdfRect[] {
  const rects: PdfRect[] = [];
  for (let i = 0; i + 7 < quads.length; i += 8) {
    const xs = [quads[i]!, quads[i + 2]!, quads[i + 4]!, quads[i + 6]!];
    const ys = [quads[i + 1]!, quads[i + 3]!, quads[i + 5]!, quads[i + 7]!];
    rects.push(
      pdfBottomRectToTopLeft(
        Math.min(...xs),
        Math.min(...ys),
        Math.max(...xs),
        Math.max(...ys),
        pageHeight,
      ),
    );
  }
  return rects;
}

function rectsOverlapWithMargin(a: PdfRect, b: PdfRect, pad = 2.5): boolean {
  const ax0 = a.x - pad;
  const ay0 = a.y - pad;
  const ax1 = a.x + a.w + pad;
  const ay1 = a.y + a.h + pad;
  const bx0 = b.x;
  const by0 = b.y;
  const bx1 = b.x + b.w;
  const by1 = b.y + b.h;
  return ax0 < bx1 && ax1 > bx0 && ay0 < by1 && ay1 > by0;
}

async function extractTextItemsViaPdfjs(
  pdfBytes: Uint8Array,
): Promise<Map<number, { pageWidth: number; items: PdfTextItem[] }>> {
  const result = new Map<number, { pageWidth: number; items: PdfTextItem[] }>();
  try {
    // Indirect dynamic import prevents esbuild from bundling pdfjs-dist into extension.cjs.
    const pdfjsSpec = ['pdfjs-dist', 'legacy', 'build', 'pdf.mjs'].join('/');
    const pdfjs = (await import(pdfjsSpec)) as {
      getDocument: (opts: {
        data: Uint8Array;
        useWorkerFetch?: boolean;
        isEvalSupported?: boolean;
        verbosity?: number;
      }) => {
        promise: Promise<{
          numPages: number;
          getPage: (n: number) => Promise<{
            getViewport: (opts: { scale: number }) => { width: number; height: number };
            getTextContent: () => Promise<{
              items: Array<{
                str?: string;
                transform?: number[];
                width?: number;
                height?: number;
              }>;
            }>;
          }>;
          destroy: () => Promise<void>;
        }>;
      };
    };

    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(pdfBytes),
      useWorkerFetch: false,
      isEvalSupported: false,
      verbosity: 0,
    });
    const doc = await loadingTask.promise;
    try {
      for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        const vp = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const items: PdfTextItem[] = [];
        for (const raw of content.items) {
          if (!raw.str || !raw.transform || raw.transform.length < 6) continue;
          const x = raw.transform[4]!;
          const baselineY = raw.transform[5]!;
          const h = Math.max(
            1,
            raw.height || Math.hypot(raw.transform[2]!, raw.transform[3]!) || 10,
          );
          const w = Math.max(1, raw.width ?? raw.str.length * 4);
          items.push({
            str: raw.str,
            x,
            y: Math.max(0, vp.height - baselineY - h),
            w,
            h,
          });
        }
        result.set(p, { pageWidth: vp.width, items });
      }
    } finally {
      await doc.destroy();
    }
  } catch {
    // Caller falls back to pdftotext -bbox-layout when pdfjs-dist cannot initialize.
  }
  return result;
}

function extractTextItemsViaPdftotext(
  pdfBytes: Uint8Array,
  pdfPath?: string,
): Map<number, { pageWidth: number; items: PdfTextItem[] }> {
  const result = new Map<number, { pageWidth: number; items: PdfTextItem[] }>();
  let tempFile: string | undefined;
  let targetPath = pdfPath;
  try {
    if (!targetPath || !fs.existsSync(targetPath)) {
      tempFile = path.join(os.tmpdir(), `palimtex-annot-${Date.now()}.pdf`);
      fs.writeFileSync(tempFile, pdfBytes);
      targetPath = tempFile;
    }
    const res = spawnSync('pdftotext', ['-bbox-layout', targetPath, '-'], {
      encoding: 'utf8',
      env: buildTexProcessEnv(),
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error || res.status !== 0 || !res.stdout) return result;
    const pageRe = /<page\s+width="([\d.]+)"\s+height="([\d.]+)">([\s\S]*?)<\/page>/g;
    let pm: RegExpExecArray | null;
    let pageNo = 0;
    while ((pm = pageRe.exec(res.stdout)) !== null) {
      pageNo += 1;
      const pageWidth = Number.parseFloat(pm[1]!);
      const body = pm[3]!;
      const items: PdfTextItem[] = [];
      const wordRe =
        /<word\s+xMin="([\d.]+)"\s+yMin="([\d.]+)"\s+xMax="([\d.]+)"\s+yMax="([\d.]+)">([\s\S]*?)<\/word>/g;
      let wm: RegExpExecArray | null;
      while ((wm = wordRe.exec(body)) !== null) {
        const xMin = Number.parseFloat(wm[1]!);
        const yMin = Number.parseFloat(wm[2]!);
        const xMax = Number.parseFloat(wm[3]!);
        const yMax = Number.parseFloat(wm[4]!);
        const str = wm[5]!
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'");
        items.push({
          str,
          x: xMin,
          y: yMin,
          w: Math.max(1, xMax - xMin),
          h: Math.max(1, yMax - yMin),
        });
      }
      result.set(pageNo, { pageWidth, items });
    }
  } catch {
    // Ignore when pdftotext is absent.
  } finally {
    if (tempFile && fs.existsSync(tempFile)) {
      fs.rmSync(tempFile, { force: true });
    }
  }
  return result;
}

/**
 * Parse standard PDF annotations (`/Text`, `/Highlight`, `/StrikeOut`, `/Underline`, `/FreeText`)
 * from a PDF byte buffer, converting coordinates to top-left PDF points and extracting quoted text.
 */
export async function parseExternalPdfAnnotations(
  pdfBytes: Uint8Array,
  opts: ParseExternalPdfAnnotationsOptions = {},
): Promise<ParsedExternalAnnotation[]> {
  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const pages = pdfDoc.getPages();
  const context = pdfDoc.context;

  // Build page text cache lazily only if we actually see markup/comment annotations.
  let textCache: Map<number, { pageWidth: number; items: PdfTextItem[] }> | null = null;
  const getPageItems = async (
    pageNo: number,
    pageWidth: number,
  ): Promise<{ pageWidth: number; items: PdfTextItem[] }> => {
    if (opts.extractPageTextItems) {
      return { pageWidth, items: await opts.extractPageTextItems(pageNo) };
    }
    if (!textCache) {
      textCache = await extractTextItemsViaPdfjs(pdfBytes);
      if (textCache.size === 0) {
        textCache = extractTextItemsViaPdftotext(pdfBytes, opts.pdfPath);
      }
    }
    return textCache.get(pageNo) ?? { pageWidth, items: [] };
  };

  interface RawAnnotEntry {
    refKey: string;
    page: number;
    pageWidth: number;
    pageHeight: number;
    subtype: ExternalPdfAnnotationSubtype;
    externalAnnotationId: string;
    externalAuthor?: string;
    externalTimestamp?: string;
    contents: string;
    rects: PdfRect[];
    irtRefKey?: string;
  }

  const rawEntries: RawAnnotEntry[] = [];
  const byRefKey = new Map<string, RawAnnotEntry>();

  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const page = pages[pIdx]!;
    const pageNumber = pIdx + 1;
    const { width: pageWidth, height: pageHeight } = page.getSize();
    const annots = page.node.Annots();
    if (!annots) continue;

    for (let i = 0; i < annots.size(); i++) {
      const rawRef = annots.get(i);
      const dict = context.lookup(rawRef);
      if (!(dict instanceof PDFDict)) continue;

      const subtypeObj = dict.lookup(PDFName.of('Subtype'));
      const subtypeName =
        subtypeObj instanceof PDFName ? subtypeObj.decodeText().replace(/^\//, '') : '';
      if (!SUPPORTED_SUBTYPES.has(subtypeName as ExternalPdfAnnotationSubtype)) {
        continue;
      }
      const subtype = subtypeName as ExternalPdfAnnotationSubtype;

      const nm = decodePdfTextObject(dict.lookup(PDFName.of('NM')))?.trim();
      const externalAnnotationId = nm || `page-${pageNumber}-annot-${i + 1}`;
      const contents = (decodePdfTextObject(dict.lookup(PDFName.of('Contents'))) ?? '').trim();
      const externalAuthor = decodePdfTextObject(dict.lookup(PDFName.of('T')))?.trim() || undefined;
      const rawDate =
        decodePdfTextObject(dict.lookup(PDFName.of('M'))) ??
        decodePdfTextObject(dict.lookup(PDFName.of('CreationDate')));
      const externalTimestamp = parsePdfDate(rawDate);

      const quadNums = readNumberArray(dict.lookup(PDFName.of('QuadPoints')));
      let rects = quadNums.length >= 8 ? quadPointsToTopLeftRects(quadNums, pageHeight) : [];
      if (rects.length === 0) {
        const rectNums = readNumberArray(dict.lookup(PDFName.of('Rect')));
        if (rectNums.length >= 4) {
          rects = [
            pdfBottomRectToTopLeft(
              rectNums[0]!,
              rectNums[1]!,
              rectNums[2]!,
              rectNums[3]!,
              pageHeight,
            ),
          ];
        }
      }
      if (rects.length === 0) continue;

      const irtVal = dict.get(PDFName.of('IRT'));
      const irtRefKey = irtVal instanceof PDFRef ? irtVal.toString() : undefined;
      const refKey = rawRef instanceof PDFRef ? rawRef.toString() : `inline-${pageNumber}-${i}`;

      const entry: RawAnnotEntry = {
        refKey,
        page: pageNumber,
        pageWidth,
        pageHeight,
        subtype,
        externalAnnotationId,
        ...(externalAuthor ? { externalAuthor } : {}),
        ...(externalTimestamp ? { externalTimestamp } : {}),
        contents,
        rects,
        ...(irtRefKey ? { irtRefKey } : {}),
      };
      rawEntries.push(entry);
      byRefKey.set(refKey, entry);
    }
  }

  // Group /IRT reply annotations onto their parent annotation.
  const repliesByParent = new Map<
    string,
    Array<{ author?: string; timestamp?: string; contents: string }>
  >();
  const topLevelEntries: RawAnnotEntry[] = [];
  for (const entry of rawEntries) {
    if (entry.irtRefKey && byRefKey.has(entry.irtRefKey)) {
      if (entry.contents) {
        const list = repliesByParent.get(entry.irtRefKey) ?? [];
        list.push({
          ...(entry.externalAuthor ? { author: entry.externalAuthor } : {}),
          ...(entry.externalTimestamp ? { timestamp: entry.externalTimestamp } : {}),
          contents: entry.contents,
        });
        repliesByParent.set(entry.irtRefKey, list);
      }
    } else {
      topLevelEntries.push(entry);
    }
  }

  const parsed: ParsedExternalAnnotation[] = [];
  for (const entry of topLevelEntries) {
    let quotedText: string | undefined;
    const { pageWidth, items } = await getPageItems(entry.page, entry.pageWidth);
    if (items.length > 0) {
      const { items: bodyItems } = filterLinenoMarginItems(items, pageWidth);
      const overlapping = bodyItems.filter((it) => {
        const itRect: PdfRect = { x: it.x, y: it.y, w: it.w, h: it.h };
        return entry.rects.some((r) => rectsOverlapWithMargin(r, itRect));
      });
      if (overlapping.length > 0) {
        const ordered = orderColumnAwareItems(overlapping, pageWidth);
        const joined = normalizePdfSelectionText(
          ordered
            .map((it) => it.str)
            .join(' ')
            .replace(/\s+([,.;:!?])/g, '$1'),
        );
        if (joined) quotedText = joined;
      }
    }

    const replies = repliesByParent.get(entry.refKey) ?? [];
    const fingerprint = sha256(
      canonicalJson({
        page: entry.page,
        subtype: entry.subtype,
        externalAnnotationId: entry.externalAnnotationId,
        rects: entry.rects,
        contents: entry.contents,
        externalAuthor: entry.externalAuthor ?? null,
        externalTimestamp: entry.externalTimestamp ?? null,
      }),
    );

    parsed.push({
      page: entry.page,
      pageWidth: entry.pageWidth,
      pageHeight: entry.pageHeight,
      subtype: entry.subtype,
      externalAnnotationId: entry.externalAnnotationId,
      ...(entry.externalAuthor ? { externalAuthor: entry.externalAuthor } : {}),
      ...(entry.externalTimestamp ? { externalTimestamp: entry.externalTimestamp } : {}),
      contents: entry.contents,
      ...(quotedText ? { quotedText } : {}),
      rects: entry.rects,
      replies,
      fingerprint,
    });
  }

  return parsed;
}

export interface ImportExternalPdfAnnotationsOptions {
  pdfPath: string;
  synctexPath?: string;
  roundId?: string;
  usePdfAuthor?: boolean;
  historyMode?: HistoryMode;
  extractPageTextItems?: ParseExternalPdfAnnotationsOptions['extractPageTextItems'];
}

export interface ImportExternalPdfAnnotationsResult {
  pdfPath: string;
  synctexPath?: string;
  totalParsed: number;
  imported: Comment[];
  skippedDuplicates: number;
  anchoredToSource: number;
  ambiguous: number;
  pdfOnly: number;
}

function discoverSynctexForExternalImport(
  projectRoot: string,
  pdfPath: string,
  explicitSynctex?: string,
): string | undefined {
  if (explicitSynctex) {
    const abs = path.resolve(explicitSynctex);
    if (fs.existsSync(abs)) return abs;
  }
  const dir = path.dirname(pdfPath);
  const stem = path.basename(pdfPath, path.extname(pdfPath));
  const siblingCandidates = [
    path.join(dir, `${stem}.synctex.gz`),
    path.join(dir, `${stem}.synctex`),
  ];
  for (const cand of siblingCandidates) {
    if (fs.existsSync(cand)) return cand;
  }
  // Check project build outputs if PDF filename shares the root stem (or only one synctex exists)
  const buildDirs = [
    path.join(projectRoot, 'palimtex', 'build', 'proposed'),
    path.join(projectRoot, 'palimtex', 'build', 'shadow-proposed'),
    path.join(projectRoot, 'palimtex', 'build', 'canonical'),
    path.join(projectRoot, 'palimtex', 'build', 'shadow-canonical'),
  ];
  for (const bDir of buildDirs) {
    if (!fs.existsSync(bDir)) continue;
    const files = fs.readdirSync(bDir).filter((f) => f.endsWith('.synctex.gz'));
    if (files.length === 1) {
      return path.join(bDir, files[0]!);
    }
  }
  return undefined;
}

/**
 * Import annotations from an externally annotated PDF into PalimTeX's shared review state,
 * deduplicating repeated imports and recording full provenance.
 */
export async function importExternalPdfAnnotations(
  projectRoot: string,
  actor: EventActor,
  opts: ImportExternalPdfAnnotationsOptions,
): Promise<ImportExternalPdfAnnotationsResult> {
  const absRoot = path.resolve(projectRoot);
  const absPdf = path.resolve(opts.pdfPath);
  if (!fs.existsSync(absPdf)) {
    throw new Error(`Annotated PDF not found: ${opts.pdfPath}`);
  }

  const pdfBytes = fs.readFileSync(absPdf);
  const pdfBuildHash = sha256(pdfBytes);
  const sourcePdfFileName = path.basename(absPdf);
  const relFromRoot = path.relative(absRoot, absPdf).split(path.sep).join('/');
  const sourcePdfRelPath =
    !relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot) ? relFromRoot : undefined;

  const existingState = readCurrentState(absRoot);
  const matchingBuilds = [...existingState.pdfBuilds.values()].filter(
    (build) => build.pdfSha256 === pdfBuildHash,
  );
  const associatedBuild = matchingBuilds.length === 1 ? matchingBuilds[0] : undefined;
  let synctexPath = discoverSynctexForExternalImport(absRoot, absPdf, opts.synctexPath);
  // `synctex edit` expects <pdfStem>.synctex.gz matching the queried PDF file.
  let synctexTargetPdfPath: string | undefined = absPdf;
  if (associatedBuild) {
    const archivedPdf = associatedBuild.artifacts.pdfRelPath
      ? path.join(absRoot, ...associatedBuild.artifacts.pdfRelPath.split('/'))
      : undefined;
    const archivedSynctex = associatedBuild.artifacts.synctexRelPath
      ? path.join(absRoot, ...associatedBuild.artifacts.synctexRelPath.split('/'))
      : undefined;
    if (
      associatedBuild.artifactLifecycle === 'retained' &&
      archivedPdf &&
      archivedSynctex &&
      fs.existsSync(archivedPdf) &&
      fs.existsSync(archivedSynctex) &&
      sha256(fs.readFileSync(archivedPdf)) === associatedBuild.pdfSha256 &&
      Boolean(associatedBuild.synctexSha256) &&
      sha256(fs.readFileSync(archivedSynctex)) === associatedBuild.synctexSha256
    ) {
      synctexTargetPdfPath = archivedPdf;
      synctexPath = archivedSynctex;
    } else {
      synctexTargetPdfPath = undefined;
      synctexPath = undefined;
    }
  } else if (synctexPath) {
    const synBase = path.basename(synctexPath).replace(/\.synctex(?:\.gz)?$/i, '');
    const siblingPdf = path.join(path.dirname(synctexPath), `${synBase}.pdf`);
    if (fs.existsSync(siblingPdf)) {
      synctexTargetPdfPath = siblingPdf;
    }
  } else {
    synctexTargetPdfPath = undefined;
  }

  const parsedAnnotations = await parseExternalPdfAnnotations(pdfBytes, {
    pdfPath: absPdf,
    extractPageTextItems: opts.extractPageTextItems,
  });

  const seenFingerprints = new Set<string>();
  const seenFileAnnotKeys = new Set<string>();
  for (const existing of existingState.comments.values()) {
    if (existing.status === 'deleted') continue;
    const prov = existing.externalPdfProvenance;
    if (!prov) continue;
    seenFingerprints.add(prov.fingerprint);
    seenFileAnnotKeys.add(`${prov.sourcePdfFileName}::${prov.externalAnnotationId}`);
  }

  const imported: Comment[] = [];
  let skippedDuplicates = 0;
  let anchoredToSource = 0;
  let ambiguous = 0;
  let pdfOnly = 0;

  for (const annot of parsedAnnotations) {
    const key = `${sourcePdfFileName}::${annot.externalAnnotationId}`;
    if (seenFingerprints.has(annot.fingerprint) || seenFileAnnotKeys.has(key)) {
      skippedDuplicates += 1;
      continue;
    }

    let body = annot.contents;
    if (!body) {
      body = annot.quotedText ? `[${annot.subtype}] "${annot.quotedText}"` : `[${annot.subtype}]`;
    }
    if (annot.replies.length > 0) {
      const replyLines = annot.replies.map(
        (r) => `Reply (${r.author ?? 'external'}): ${r.contents}`,
      );
      body = `${body}\n${replyLines.join('\n')}`;
    }

    const anchored = anchorPdfSelectionToSource({
      projectRoot: absRoot,
      ...(synctexTargetPdfPath ? { pdfPath: synctexTargetPdfPath, synctexPath } : {}),
      commentPdfPath: absPdf,
      page: annot.page,
      rects: annot.rects,
      selectedText: annot.quotedText,
      isRegionSelection: annot.subtype === 'Text' && !annot.quotedText,
      pdfBuildHash,
      ...(associatedBuild
        ? {
            buildId: associatedBuild.buildId,
            sourceSnapshotId: associatedBuild.sourceSnapshotId,
            buildPublishedAt: associatedBuild.publishedAt,
            buildAssociation: 'hash_unique' as const,
          }
        : {
            buildAssociation:
              matchingBuilds.length === 0 ? ('untracked' as const) : ('legacy_unknown' as const),
          }),
      createdAt: new Date().toISOString(),
    });

    if (anchored.anchor.current.status === 'ambiguous') {
      ambiguous += 1;
    } else if (anchored.anchor.current.relPath && anchored.anchor.current.from !== undefined) {
      anchoredToSource += 1;
    } else {
      pdfOnly += 1;
    }

    const provenance: ExternalPdfAnnotationProvenance = {
      sourcePdfFileName,
      ...(sourcePdfRelPath ? { sourcePdfRelPath } : {}),
      externalAnnotationId: annot.externalAnnotationId,
      fingerprint: annot.fingerprint,
      subtype: annot.subtype,
      ...(annot.externalAuthor ? { externalAuthor: annot.externalAuthor } : {}),
      ...(annot.externalTimestamp ? { externalTimestamp: annot.externalTimestamp } : {}),
      page: annot.page,
    };

    const commentActor: EventActor =
      opts.usePdfAuthor && annot.externalAuthor
        ? { kind: 'human', name: annot.externalAuthor }
        : actor;

    const created = createComment(absRoot, commentActor, {
      body,
      roundId: opts.roundId,
      anchor: {
        kind: 'prebuilt',
        anchor: { ...anchored.anchor, anchorId: 'ANC-PENDING' },
      },
      externalPdfProvenance: provenance,
      historyMode: opts.historyMode,
    });

    seenFingerprints.add(annot.fingerprint);
    seenFileAnnotKeys.add(key);
    imported.push(created);
  }

  return {
    pdfPath: absPdf,
    ...(synctexPath ? { synctexPath } : {}),
    totalParsed: parsedAnnotations.length,
    imported,
    skippedDuplicates,
    anchoredToSource,
    ambiguous,
    pdfOnly,
  };
}
