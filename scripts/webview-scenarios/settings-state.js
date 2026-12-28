/**
 * What an invented project's Settings page shows, for the page on its own (pages/settings.html) and
 * in the desktop app's window (pages/app-find-pages.html).
 */
window.settingsState = () => ({
  projectName: 'two-doc-paper',
  colors: {},
  documents: [
    {
      path: 'src/article.tex',
      role: 'main',
      history: 'archive',
      bib: ['src/refs.bib'],
      primary: true,
    },
    {
      path: 'src/backup_old/article_old.tex',
      role: 'none',
      history: 'archive',
      bib: [],
      primary: false,
      note: 'backup or archive folder',
    },
    {
      path: 'src/supplement.tex',
      role: 'supplement',
      history: 'latest-only',
      bib: [],
      primary: false,
    },
  ],
  renderDir: 'rendered_pdfs',
  archive: {
    recentBuilds: 10,
    dailyCanonicalDays: 30,
    dailyTextVersionDays: 365,
    cleanup: 'automatic',
    keptBuilds: 3,
    keptBytes: 4_300_000,
    removableBuilds: 0,
    removableBytes: 0,
    removableOther: '',
  },
  checkpoints: {
    automaticAfterDays: 7,
    automaticKept: 3,
    list: [
      {
        checkpointId: 'CKP-003',
        name: 'Automatic: as left on 2026-11-20 (back after 10 days)',
        kind: 'automatic',
        createdAt: '2026-11-30T08:00:00.000Z',
        documents: [
          { rootTex: 'src/article.tex', pdf: 'pending' },
          { rootTex: 'src/supplement.tex', pdf: 'ready' },
        ],
      },
      {
        checkpointId: 'CKP-001',
        name: 'Sent to co-authors',
        note: 'Round one',
        kind: 'manual',
        createdAt: '2026-11-12T16:30:00.000Z',
        documents: [
          { rootTex: 'src/article.tex', pdf: 'ready' },
          { rootTex: 'src/supplement.tex', pdf: 'failed' },
        ],
      },
    ],
  },
  submission: {
    recorded: true,
    profiles: [
      {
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
      },
      {
        name: 'Journal-C',
        singleTex: false,
        bibliography: 'bib',
        figures: {
          types: ['tif', 'eps'],
          minDpi: 600,
          color: 'cmyk',
          naming: 'Fig{n}',
          placement: 'separate',
        },
      },
    ],
  },
  agentDecisions: { chosen: 'allowed' },
  fixed: { historyMode: 'per-user', gitPolicy: 'track-history' },
  personal: {
    displayName: '',
    usualName: 'reviewer',
    pdfOpenMode: 'builtin',
    autoRefreshProposedPdf: true,
    allowShellEscape: false,
    historyMode: 'per-user',
  },
  agent: {
    launch: 'app',
    choices: [
      { id: 'app', name: 'PalimTeX’s agent' },
      { id: 'terminal', name: 'An agent in the Terminal' },
    ],
    forOneSend: ['An agent in the Terminal'],
    command: 'claude',
    newSession: false,
  },
});

/** The paper’s references, each in another state (Reference PDFs). */
window.settingsReferences = {
  sharedFolders: ['/Users/ada/Zotero/storage'],
  looks: true,
  hasFolder: true,
  list: {
    finished: true,
    counts: {},
    folders: [
      { kind: 'paper_folder', path: 'bib_pdfs', pdfs: 3 },
      {
        kind: 'shared_folder',
        path: '/Users/ada/Zotero/storage',
        pdfs: 0,
        problem: 'This folder is not there now.',
      },
    ],
    references: [
      ['lanterns', 'paper_folder', "In this paper's folder"],
      ['harbour', 'not_sure', 'Not sure'],
      ['absent', 'no_pdf', 'No PDF found'],
      ['maps', 'no_text', 'PDF without readable text'],
    ].map(([key, state, inWords]) => ({
      key,
      title: `The ${key} paper`,
      authors: 'Holm',
      year: '2031',
      bibFile: 'refs.bib',
      state,
      inWords,
      ...(state === 'not_sure'
        ? {
            possible: [
              {
                path: 'bib_pdfs/scan 14.pdf',
                name: 'scan 14.pdf',
                signs: {
                  ...{ title: true, author: true, year: false },
                  inWords:
                    'The title and the first author agree; the year 2031 is not on the first page',
                },
              },
            ],
          }
        : state === 'no_pdf'
          ? {}
          : { pdf: { path: `bib_pdfs/${key}.pdf`, name: `${key}.pdf` } }),
    })),
  },
};

/** The desktop app's own dictation (experimental), one model downloading and one here. */
window.settingsDictation = {
  use: 'system',
  model: 'small',
  language: 'auto',
  languages: [
    { id: 'en', name: 'English' },
    { id: 'zh', name: 'Chinese' },
  ],
  putsRight: true,
  words: ['Quillon'],
  folder: '/Users/ada/Library/Application Support/PalimTeX/desktop/speech-models',
  room: '354 MB',
  showLabel: 'Show in Finder',
  models: [
    ['small', 'Small Voice', 'here', '253 MB', 100],
    ['middle', 'Middle Voice', 'downloading', '101 MB', 19],
    ['large', 'Large Voice', 'none', '0 MB', 0],
  ].map(([id, name, state, onDisk, percent], i) => ({
    ...{ id, name, state, onDisk, percent },
    goodFor: `Good for ${name.toLowerCase()}s.`,
    licence: 'Apache 2.0',
    size: ['253 MB', '528 MB', '851 MB'][i],
  })),
};
