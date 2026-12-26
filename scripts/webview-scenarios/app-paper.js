/**
 * An invented paper for the desktop app's window (app-window.js): its files, a suggestion that
 * waits, comments with replies, to-dos, what was decided, a session with the agent and a terminal.
 * The word looked for in every part is "station".
 */
const SECTION = 'sections/timing.tex';
const SOURCE = [
  '\\section{Timing}',
  '',
  'Each station was timed over one week, and the quick layout shortened the slowest station.',
  '',
  ...Array.from({ length: 40 }, (_, i) => `Filler paragraph ${i} about assembly.\n`),
  'The caf\u00e9 beside the last station stayed open; its owner\u2019s clock was wrong.',
  '',
].join('\n');
const NOTE =
  '# Reading notes\n\nAsk about the **station** at the door.\n\n- one station\n- one week\n';

const span = (words) => {
  const from = SOURCE.indexOf(words);
  return { from, to: from + words.length };
};
const at = '2026-12-01T10:00:00Z';
const suggestion = {
  revisionId: 'REV-001',
  batchId: 'BATCH-001',
  commentIds: [],
  dependsOnRevisionIds: [],
  sourceOps: [
    {
      opId: 'op1',
      relPath: SECTION,
      kind: 'replace',
      ...span('quick'),
      expectedOriginal: 'quick',
      replacement: 'second',
      baseSha256: 'x',
      contextPrefix: '',
      contextSuffix: '',
    },
  ],
  assetOps: [],
  status: 'pending',
  explanation: 'Say which layout.',
  citedHistoryIds: [],
  verificationFindings: [],
  createdAt: at,
  updatedAt: at,
};

const card = (commentId, over = {}) => ({
  commentId,
  surface: 'doc',
  status: 'open',
  anchorStatus: 'valid',
  anchorLabel: 'Anchored',
  confidence: 1,
  body: `${commentId} is about the wording.`,
  author: 'reviewer',
  replies: [],
  linkedRevisionIds: [],
  createdAt: at,
  updatedAt: at,
  canReopen: false,
  canSupersede: true,
  origin: `Main \u00b7 ${SECTION} \u00b7 line 3`,
  relPath: SECTION,
  ...span('over one week'),
  quote: 'over one week',
  fromOtherPdf: false,
  isTodo: false,
  documents: ['main.tex'],
  thread: [],
  unsentCount: 0,
  sendState: 'none',
  ...over,
});
const reply = (n, text, byAgent = false) => ({
  entryId: `E${n}`,
  replyId: `R${n}`,
  kind: 'reply',
  at,
  who: byAgent ? 'helper' : 'reviewer',
  name: byAgent ? 'helper' : 'reviewer',
  byAgent,
  summary: 'replied',
  text,
});
const snapshot = {
  projectRoot: '/invented/station-paper',
  me: 'reviewer',
  initialized: true,
  activeRound: null,
  rounds: [],
  openComments: [
    card('C001', { body: 'Which station is the slowest?' }),
    // Folded at rest: only the newest reply is on its card.
    card('C002', {
      thread: [
        reply(1, 'The packing station, I think.'),
        reply(2, 'It is the painting one.', true),
        reply(3, 'Fine.'),
      ],
    }),
    card('C003', { isTodo: true, todoLabel: 'To-do', body: 'Time the last station again.' }),
    card('C004', { isTodo: true, todoLabel: 'To-do', body: 'Ask for the raw numbers.' }),
  ],
  highlights: [],
  pendingBatches: [
    {
      batchId: 'BATCH-001',
      name: 'Wording',
      origin: 'agent_cli',
      status: 'open',
      provenance: { agentName: 'helper', author: 'helper', createdAt: at },
      revisions: [
        {
          revisionId: 'REV-001',
          batchId: 'BATCH-001',
          status: 'pending',
          explanation: 'Say which layout.',
          commentIds: [],
          citedHistoryIds: [],
          verificationFindings: [],
          relPath: SECTION,
          ...span('quick'),
          diffPreview: '',
          changes: [{ relPath: SECTION, removed: 'quick', inserted: 'second' }],
          editableText: 'second',
          updatedAt: at,
          documents: ['main.tex'],
        },
      ],
    },
  ],
  conflicts: [],
  unsavedDirtyPaths: [],
  verifyReport: null,
  // Behind the folded Resolved, on the To-dos page behind the folded Done.
  historicalComments: [
    card('C008', { status: 'resolved', canReopen: true, body: 'The first station has no name.' }),
    card('C009', {
      isTodo: true,
      todoLabel: 'To-do',
      status: 'resolved',
      done: true,
      canReopen: true,
      body: 'Draw each station.',
    }),
  ],
  historicalRevisions: [],
  searchQuery: '',
  searchHits: [],
  todoCounts: { open: 2, done: 1 },
  todoTypes: [],
  documents: [{ path: 'main.tex', label: 'Main' }],
  sections: [{ ids: ['C001', 'C002', 'C003', 'C004'] }],
  unsent: [],
  changeSummaries: [],
  history: ['shortened the station', 'named a station', 'by shift'].map((words, i) => ({
    revisionId: `REV-01${i}`,
    outcome: 'accepted',
    at,
    suggestedBy: { name: 'reviewer', agent: false },
    decidedBy: { name: 'reviewer', agent: false },
    changes: [{ relPath: SECTION, removed: `old ${i}`, inserted: words }],
    files: [],
    place: { relPath: SECTION, ...span('one week') },
    simple: true,
  })),
};

const place = (title, from, over = {}) => ({
  kind: 'heading',
  title,
  level: 0,
  file: SECTION,
  from,
  to: from + 1,
  suggestions: 0,
  comments: 0,
  ...over,
});
const review = (mode) => ({
  title: mode ?? 'review',
  html: `<link rel="stylesheet" href="webview-sidebar.css"></head>
    <body><div id="app"${mode ? ` data-mode="${mode}"` : ''}></div>
    <script src="webview-sidebar.js"></script></body></html>`,
  load: [{ type: 'sidebar.snapshot', snapshot }],
});

window.stationPaper = async () => {
  const bytes = new Uint8Array(await (await fetch('/long.pdf')).arrayBuffer());
  let pdf = '';
  for (const byte of bytes) pdf += String.fromCharCode(byte);
  return {
    paper: {
      documents: [
        {
          path: 'main.tex',
          role: 'main',
          title: 'Timing an Assembly Line',
          contents: [
            place('Timing', 0),
            place('The first station', 40, { level: 1, comments: 2 }),
            place('The last station', 90, { level: 1, suggestions: 1 }),
            place('Results', 200),
          ],
          files: ['main.tex', SECTION],
          figures: Array.from({ length: 9 }, (_, i) => ({
            name: i === 8 ? 'station-plan.png' : `chart-${i}.png`,
            image: `figures/chart-${i}.png`,
            file: SECTION,
            from: 0,
            to: 1,
          })),
          bibliographies: [{ path: 'references.bib', entries: 7 }],
          versions: [],
        },
      ],
      texFiles: [],
      unused: [],
      notes: ['reading.md'],
      notesFolder: '',
      setUp: true,
    },
    files: {
      files: [
        'main.tex',
        SECTION,
        'reading.md',
        'references.bib',
        'data/raw/station-times.csv',
        'data/station.py',
      ],
      left: {},
    },
    texts: { 'main.tex': SOURCE, [SECTION]: SOURCE, 'reading.md': NOTE },
    terminal: 'station 1 done\r\nstation 2 done\r\n$ ',
    agent: {
      sendTo: 'chat',
      rounds: 'continue',
      accounts: [],
      signInWays: [],
      models: [{ id: 'm', name: 'Stand-in', provider: 'p', providerName: 'Stand-ins' }],
      model: 'm',
      helper: 'none',
      conversation: { id: 'S1', startedAt: at, title: 'The slowest station' },
      items: [
        { id: 'a', at, kind: 'person', text: 'Which station is the slowest?' },
        { id: 'b', at, kind: 'agent', text: 'The **painting** station: it took a week.' },
      ],
      waiting: [],
      running: false,
      allowedRuns: { everything: false, runs: [] },
      others: [],
    },
    views: {
      'palimtex.documentView': {
        title: 'timing.tex',
        html: `<link rel="stylesheet" href="webview-doc.css"></head><body><div id="app"></div>
          <script type="module" src="webview-doc.js"></script></body></html>`,
        load: [
          {
            type: 'document.load',
            relPath: SECTION,
            text: SOURCE,
            baseSha256: 'x',
            mode: 'suggesting',
            viewMode: 'redline',
            outline: [],
            comments: [],
            revisions: [suggestion],
            batches: [
              {
                batchId: 'BATCH-001',
                name: 'Wording',
                origin: 'agent_cli',
                provenance: { author: 'helper', createdAt: at },
                status: 'open',
                revisionIds: ['REV-001'],
              },
            ],
            conflicts: [],
          },
        ],
      },
      'palimtex.pdfPanel': {
        title: 'station.pdf',
        html: `<link rel="stylesheet" href="webview-pdf.css"></head><body><div id="app"></div>
          <script type="module" src="webview-pdf.js"></script></body></html>`,
        load: [
          {
            type: 'pdf.load',
            pdfBase64: btoa(pdf),
            pdfBuildHash: 'hash-1',
            workerUrl: `${window.location.origin}/webview-pdf.worker.mjs`,
            mode: 'canonical',
            availableModes: ['canonical'],
            title: 'station.pdf',
            overlays: [],
          },
        ],
      },
      'palimtex.reviewSidebar': review(),
      'palimtex.reviewThreads': review('threads'),
      'palimtex.history': review('history'),
      'palimtex.todos': review('todos'),
    },
  };
};
