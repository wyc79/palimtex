/** The numbers a published paper is known by, DOI and arXiv, however they are written. Browser-safe. */

/** A DOI as compared: lower case, without a resolver's address or LaTeX's escapes. */
export function plainDoi(written: string | undefined): string | undefined {
  const found = /10\.\d{4,9}\/\S+/.exec((written ?? '').replace(/\\([_%&#{}])/g, '$1'));
  return found ? withoutTrailing(found[0]).toLowerCase() : undefined;
}

/** What a publisher puts after the DOI in the address of a paper's page, or of a file of it. */
const AFTER_DOI =
  /\/(?:abstract|summary|full|html|e?pdf|pdfdirect|references|citedby|figures|tables|supp(?:info|lementary|l_file|l)|assets?|media|download)(?:\/.*)?$/i;

/**
 * The DOI in a web address, where it is surely one: a resolver's (`https://doi.org/10.…`), or a
 * publisher's page that has it after `/doi/`. What a publisher adds to it is cut off; an address
 * with more behind it that is not known gives none. None is given for an arXiv paper's either: its
 * number is read from the address itself (`arxivNumberOf`).
 */
export function doiOfAddress(written: string | undefined): string | undefined {
  const address = (written ?? '').replace(/\\([_%&#])/g, '$1');
  const found = /(\bdoi\.org|\/doi(?:\/[a-z]+){0,2})\/(10\.\d{4,9}(?:\/|%2F)[^\s?#{}]+)/i.exec(
    address,
  );
  if (!found) return undefined;
  const cut = decoded(found[2]!.replace(/;[a-z]+=.*$/i, ''))
    .replace(AFTER_DOI, '')
    .replace(/\/+$/, '');
  const isResolver = /doi\.org$/i.test(found[1]!);
  // `10.5555/harbour.1/v2`: a part of the DOI, or something of the publisher's.
  if (!isResolver && cut.split('/').length > 2) return undefined;
  const doi = plainDoi(cut);
  return doi?.startsWith('10.48550/') ? undefined : doi;
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part; // A `%` of the DOI's own.
  }
}

/** What ends a sentence or a bracket around a DOI, not the DOI itself. */
function withoutTrailing(doi: string): string {
  let rest = doi.replace(/[.,;:'"”’>\]}]+$/u, '');
  while (rest.endsWith(')') && !rest.includes('('))
    rest = rest.slice(0, -1).replace(/[.,;:]+$/, '');
  return rest;
}

/**
 * The DOIs a page shows, in order. One the page's edge cuts is given with and without the start of
 * the next line, as nothing on the page says where it ends.
 */
export function doisIn(text: string): string[][] {
  return [...text.matchAll(/\b10\.\d{4,9}\/[^\s"<>“”]*/g)].flatMap((match) => {
    const next = /^[ \t]*\n[ \t]*([^\s"<>“”]+)/.exec(text.slice(match.index + match[0].length));
    const written = [match[0], ...(next ? [`${match[0]}${next[1]}`] : [])];
    const dois = [...new Set(written.map(plainDoi))].filter((doi) => doi !== undefined);
    return dois.length > 0 ? [dois] : [];
  });
}

const ARXIV_PAPER = String.raw`(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})`;
const ARXIV_NUMBER = String.raw`${ARXIV_PAPER}(?:v\d+)?`;
const NAMED_ARXIV = new RegExp(
  String.raw`(?:arxiv(?:\.org\/(?:abs|pdf)\/|[:.\s]\s*)|\babs\/)${ARXIV_NUMBER}(?!\d)`,
  'gi',
);
/**
 * As arXiv prints it in the margin of a first page, and no list of references does: the number with
 * its version, the subject (not in the oldest) and the day.
 */
const ARXIV_STAMP = new RegExp(
  String.raw`arxiv:${ARXIV_PAPER}v\d+\s*(?:\[[a-z-]+(?:\.[a-z-]+)?\]\s*)?\d{1,2}\s+[a-z]{3}\s+\d{4}\b`,
  'i',
);

/** The arXiv numbers a text names, without their version. */
export function arxivNumbersIn(text: string): string[] {
  return [...new Set([...text.matchAll(NAMED_ARXIV)].map((match) => match[1]!.toLowerCase()))];
}

/** The number arXiv stamped on a page: the paper's own. */
export function arxivStamp(text: string): string | undefined {
  return ARXIV_STAMP.exec(text)?.[1]?.toLowerCase();
}

/** The arXiv number of a BibTeX entry: its `eprint`, else where its other fields name one. */
export function arxivNumberOf(fields: Readonly<Record<string, string>>): string | undefined {
  const { eprint } = fields;
  const kind = fields.archiveprefix ?? fields.eprinttype;
  if (eprint && (kind ? /^arxiv$/i.test(kind.trim()) : true)) {
    const own = new RegExp(`^(?:arxiv:)?${ARXIV_NUMBER}$`, 'i').exec(eprint.trim());
    if (own) return own[1]!.toLowerCase();
  }
  const elsewhere = ['doi', 'url', 'journal', 'howpublished', 'note', 'number', 'volume'];
  return arxivNumbersIn(elsewhere.map((name) => fields[name] ?? '').join('\n'))[0];
}
