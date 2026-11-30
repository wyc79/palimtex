import {
  type BibEntry,
  type LatexProjectIndex,
  formatCitationCommand,
  formatReferenceCommand,
  searchBibEntries,
  searchLabelEntries,
} from '@palimtex/core/browser';

export type ParameterPickerRequest =
  | {
      kind: 'citation';
      command: string;
      starred?: boolean;
      keys?: string[];
      prenote?: string;
      postnote?: string;
      rawLatex?: string;
      confirmLabel?: string;
      title?: string;
      canGoBack?: boolean;
      allowRawFallback?: boolean;
      index: LatexProjectIndex;
      onConfirm: (res: {
        latex: string;
        command: string;
        keys: string[];
        prenote?: string;
        postnote?: string;
      }) => void;
      onBack?: (draft: {
        command: string;
        keys: string[];
        prenote?: string;
        postnote?: string;
      }) => void;
      onRawFallback?: () => void;
      onCancel?: () => void;
    }
  | {
      kind: 'reference';
      command: string;
      target?: string;
      rawLatex?: string;
      confirmLabel?: string;
      title?: string;
      canGoBack?: boolean;
      allowRawFallback?: boolean;
      index: LatexProjectIndex;
      onConfirm: (res: { latex: string; command: string; target: string }) => void;
      onBack?: (draft: { command: string; target?: string }) => void;
      onRawFallback?: () => void;
      onCancel?: () => void;
    }
  | {
      kind: 'text';
      command: string;
      title: string;
      placeholder: string;
      initialValue?: string;
      confirmLabel?: string;
      canGoBack?: boolean;
      formatLatex: (val: string) => string;
      onConfirm: (res: { latex: string; value: string }) => void;
      onBack?: (draft: { value: string }) => void;
      onCancel?: () => void;
    }
  | {
      kind: 'environment';
      title?: string;
      canGoBack?: boolean;
      onConfirmEnv: (env: 'equation' | 'itemize' | 'enumerate' | 'figure', latex: string) => void;
      onBack?: () => void;
      onCancel?: () => void;
    };

export interface ParameterPickerController {
  open(
    req: ParameterPickerRequest,
    anchorRect: { left: number; right: number; top: number; bottom: number },
  ): void;
  close(): void;
  isOpen(): boolean;
  updateIndex(index: LatexProjectIndex): void;
}

const CITE_VARIANTS = [
  'cite',
  'citep',
  'citet',
  'citeauthor',
  'citeyear',
  'citealp',
  'citealt',
  'parencite',
  'textcite',
  'autocite',
  'footcite',
];
const REF_VARIANTS = ['ref', 'eqref', 'cref', 'Cref', 'autoref', 'pageref'];

/**
 * Shared parameter picker popup reused across Document View `\` command insertion,
 * editing committed citations/references, and amending citations/references inside pending revisions.
 */
export function createParameterPicker(hostEl: HTMLElement): ParameterPickerController {
  const root = document.createElement('div');
  root.className = 'palimtex-picker';
  root.style.display = 'none';
  hostEl.appendChild(root);

  let activeReq: ParameterPickerRequest | null = null;

  const positionSmart = (anchorRect: {
    left: number;
    right: number;
    top: number;
    bottom: number;
  }) => {
    root.style.visibility = 'hidden';
    root.style.display = 'flex';
    const w = Math.max(360, root.offsetWidth || 400);
    const h = Math.max(200, root.offsetHeight || 320);
    let left = anchorRect.left;
    if (left + w > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - w - 12);
    }
    let top = anchorRect.bottom + 8;
    if (top + h > window.innerHeight - 12) {
      top = Math.max(48, anchorRect.top - h - 8);
    }
    root.style.left = `${Math.max(12, left)}px`;
    root.style.top = `${top}px`;
    root.style.visibility = 'visible';
  };

  const close = () => {
    root.style.display = 'none';
    root.innerHTML = '';
    activeReq = null;
  };

  const renderCitation = (req: Extract<ParameterPickerRequest, { kind: 'citation' }>) => {
    root.innerHTML = '';
    let selectedCmd = req.command || 'cite';
    const selectedKeys: string[] = [...(req.keys ?? [])];
    let prenote = req.prenote ?? '';
    let postnote = req.postnote ?? '';
    let query = '';
    let bibFileFilter = 'all';
    const includeUnregStart = false;
    let includeUnregistered = includeUnregStart;
    const currentIndex = req.index;

    const head = document.createElement('div');
    head.className = 'palimtex-picker-head';
    const title = document.createElement('strong');
    title.textContent = req.title ?? 'Citation Picker';

    const cmdSelect = document.createElement('select');
    cmdSelect.className = 'palimtex-picker-select';
    const variants = new Set([selectedCmd, ...CITE_VARIANTS]);
    for (const v of variants) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = `\\${v}`;
      if (v === selectedCmd) opt.selected = true;
      cmdSelect.appendChild(opt);
    }
    head.append(title, cmdSelect);
    root.appendChild(head);

    // Selected keys chips bar
    const chipsBox = document.createElement('div');
    chipsBox.className = 'palimtex-picker-chips';
    root.appendChild(chipsBox);

    // Warnings (duplicate key / unregistered bib)
    const warnBox = document.createElement('div');
    warnBox.className = 'palimtex-picker-warn';
    warnBox.style.display = 'none';
    root.appendChild(warnBox);

    // Search + file filter row
    const searchRow = document.createElement('div');
    searchRow.className = 'palimtex-picker-row';
    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'palimtex-picker-input';
    searchInput.placeholder = 'Search title, author, year, key, venue, DOI...';

    const fileSelect = document.createElement('select');
    fileSelect.className = 'palimtex-picker-select';
    const rebuildFileSelect = () => {
      const prev = bibFileFilter;
      fileSelect.innerHTML = '';
      const allOpt = document.createElement('option');
      allOpt.value = 'all';
      allOpt.textContent = 'All active .bib';
      fileSelect.appendChild(allOpt);
      for (const f of currentIndex.registeredBibFiles) {
        const opt = document.createElement('option');
        opt.value = f;
        opt.textContent = f;
        fileSelect.appendChild(opt);
      }
      if (includeUnregistered) {
        for (const f of currentIndex.unregisteredBibFiles) {
          const opt = document.createElement('option');
          opt.value = f;
          opt.textContent = `${f} (unregistered)`;
          fileSelect.appendChild(opt);
        }
      }
      fileSelect.value = prev;
    };
    rebuildFileSelect();
    searchRow.append(searchInput, fileSelect);
    root.appendChild(searchRow);

    if (currentIndex.unregisteredBibFiles.length > 0) {
      const unregLabel = document.createElement('label');
      unregLabel.className = 'palimtex-picker-toggle';
      const unregCheck = document.createElement('input');
      unregCheck.type = 'checkbox';
      unregCheck.checked = includeUnregistered;
      unregCheck.addEventListener('change', () => {
        includeUnregistered = unregCheck.checked;
        if (!includeUnregistered && currentIndex.unregisteredBibFiles.includes(bibFileFilter)) {
          bibFileFilter = 'all';
        }
        rebuildFileSelect();
        refreshResults();
      });
      unregLabel.append(
        unregCheck,
        document.createTextNode(
          ` Search ${currentIndex.unregisteredBibFiles.length} unregistered .bib file(s)`,
        ),
      );
      root.appendChild(unregLabel);
    }

    const resultsList = document.createElement('div');
    resultsList.className = 'palimtex-picker-results';
    root.appendChild(resultsList);

    // Optional prenote/postnote inputs
    const optsRow = document.createElement('div');
    optsRow.className = 'palimtex-picker-row';
    const preInput = document.createElement('input');
    preInput.type = 'text';
    preInput.className = 'palimtex-picker-input';
    preInput.placeholder = 'Prefix (e.g. see)';
    preInput.value = prenote;
    const postInput = document.createElement('input');
    postInput.type = 'text';
    postInput.className = 'palimtex-picker-input';
    postInput.placeholder = 'Suffix (e.g. p. 12)';
    postInput.value = postnote;
    optsRow.append(preInput, postInput);
    root.appendChild(optsRow);

    // Preview + actions
    const preview = document.createElement('pre');
    preview.className = 'palimtex-picker-preview';
    root.appendChild(preview);

    const actions = document.createElement('div');
    actions.className = 'palimtex-picker-actions';
    if (req.canGoBack && req.onBack) {
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.textContent = '← Commands';
      backBtn.addEventListener('click', () => {
        const draft = {
          command: selectedCmd,
          keys: [...selectedKeys],
          ...(prenote.trim() ? { prenote: prenote.trim() } : {}),
          ...(postnote.trim() ? { postnote: postnote.trim() } : {}),
        };
        close();
        req.onBack!(draft);
      });
      actions.appendChild(backBtn);
    }
    if (req.allowRawFallback && req.onRawFallback) {
      const rawBtn = document.createElement('button');
      rawBtn.type = 'button';
      rawBtn.textContent = 'Raw LaTeX';
      rawBtn.addEventListener('click', () => {
        close();
        req.onRawFallback!();
      });
      actions.appendChild(rawBtn);
    }
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => {
      close();
      req.onCancel?.();
    });
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'primary';
    confirmBtn.textContent = req.confirmLabel ?? 'Insert';
    actions.append(cancelBtn, confirmBtn);
    root.appendChild(actions);

    const currentLatex = () =>
      formatCitationCommand({
        command: selectedCmd,
        starred: req.starred,
        prenote,
        postnote,
        keys: selectedKeys,
      });

    const syncWarningsAndPreview = () => {
      const warnings: string[] = [];
      for (const k of selectedKeys) {
        const matches = currentIndex.bibEntries.filter((e) => e.key === k);
        if (matches.some((m) => m.hasDuplicateKey)) {
          const files = matches[0]?.duplicateFiles.join(', ') ?? '';
          warnings.push(`Duplicate key "${k}" exists in multiple .bib files (${files}).`);
        } else if (matches.length > 0 && matches.every((m) => !m.registered)) {
          warnings.push(
            `Citation "${k}" is in an unregistered .bib file (${matches[0]!.bibFile}); register it in \\bibliography or \\addbibresource to compile.`,
          );
        } else if (matches.length === 0) {
          warnings.push(`Citation key "${k}" was not found in indexed project .bib files.`);
        }
      }
      if (warnings.length > 0) {
        warnBox.style.display = 'block';
        warnBox.textContent = warnings.join(' ');
      } else {
        warnBox.style.display = 'none';
        warnBox.textContent = '';
      }

      preview.textContent =
        selectedKeys.length > 0 ? currentLatex() : `\\${selectedCmd}${req.starred ? '*' : ''}{...}`;
      confirmBtn.disabled = selectedKeys.length === 0;
    };

    const renderChips = () => {
      chipsBox.innerHTML = '';
      if (selectedKeys.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'palimtex-picker-muted';
        empty.textContent = 'No references selected yet.';
        chipsBox.appendChild(empty);
      } else {
        selectedKeys.forEach((k, idx) => {
          const chip = document.createElement('span');
          chip.className = 'palimtex-picker-chip';
          chip.textContent = k;
          const rm = document.createElement('button');
          rm.type = 'button';
          rm.textContent = '×';
          rm.title = `Remove ${k}`;
          rm.addEventListener('click', () => {
            selectedKeys.splice(idx, 1);
            renderChips();
            refreshResults();
            syncWarningsAndPreview();
          });
          chip.appendChild(rm);
          chipsBox.appendChild(chip);
        });
      }
    };

    const toggleKey = (entry: BibEntry) => {
      const idx = selectedKeys.indexOf(entry.key);
      if (idx >= 0) {
        selectedKeys.splice(idx, 1);
      } else {
        selectedKeys.push(entry.key);
      }
      renderChips();
      refreshResults();
      syncWarningsAndPreview();
    };

    const refreshResults = () => {
      resultsList.innerHTML = '';
      const hits = searchBibEntries(currentIndex.bibEntries, query, {
        bibFile: bibFileFilter,
        includeUnregistered,
      }).slice(0, 40);

      if (hits.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'palimtex-picker-muted';
        empty.style.padding = '8px';
        empty.textContent =
          currentIndex.bibEntries.length === 0
            ? 'No bibliography entries found in project .bib files.'
            : 'No matching references.';
        resultsList.appendChild(empty);
        return;
      }

      for (const entry of hits) {
        const isSel = selectedKeys.includes(entry.key);
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `palimtex-picker-item${isSel ? ' selected' : ''}`;

        const topRow = document.createElement('div');
        topRow.className = 'palimtex-picker-item-title';
        topRow.textContent = entry.title;

        const metaRow = document.createElement('div');
        metaRow.className = 'palimtex-picker-item-meta';
        metaRow.textContent = [entry.shortAuthor || entry.author, entry.year, entry.venue]
          .filter(Boolean)
          .join(' · ');

        const subRow = document.createElement('div');
        subRow.className = 'palimtex-picker-item-sub';
        const keyBadge = document.createElement('code');
        keyBadge.textContent = entry.key;
        const fileTag = document.createElement('span');
        fileTag.textContent = entry.bibFile;
        subRow.append(keyBadge, fileTag);
        if (!entry.registered) {
          const b = document.createElement('span');
          b.className = 'palimtex-picker-badge warn';
          b.textContent = 'unregistered';
          subRow.appendChild(b);
        }
        if (entry.hasDuplicateKey) {
          const b = document.createElement('span');
          b.className = 'palimtex-picker-badge warn';
          b.textContent = 'duplicate key';
          subRow.appendChild(b);
        }

        item.append(topRow, metaRow, subRow);
        item.addEventListener('click', () => toggleKey(entry));
        resultsList.appendChild(item);
      }
    };

    cmdSelect.addEventListener('change', () => {
      selectedCmd = cmdSelect.value;
      syncWarningsAndPreview();
    });
    fileSelect.addEventListener('change', () => {
      bibFileFilter = fileSelect.value;
      refreshResults();
    });
    searchInput.addEventListener('input', () => {
      query = searchInput.value;
      refreshResults();
    });
    preInput.addEventListener('input', () => {
      prenote = preInput.value;
      syncWarningsAndPreview();
    });
    postInput.addEventListener('input', () => {
      postnote = postInput.value;
      syncWarningsAndPreview();
    });
    confirmBtn.addEventListener('click', () => {
      if (selectedKeys.length === 0) return;
      const latex = currentLatex();
      const out = {
        latex,
        command: selectedCmd,
        keys: [...selectedKeys],
        ...(prenote.trim() ? { prenote: prenote.trim() } : {}),
        ...(postnote.trim() ? { postnote: postnote.trim() } : {}),
      };
      close();
      req.onConfirm(out);
    });
    root.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close();
        req.onCancel?.();
      } else if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && !confirmBtn.disabled) {
        ev.preventDefault();
        confirmBtn.click();
      }
    });

    renderChips();
    refreshResults();
    syncWarningsAndPreview();
    requestAnimationFrame(() => searchInput.focus());
  };

  const renderReference = (req: Extract<ParameterPickerRequest, { kind: 'reference' }>) => {
    root.innerHTML = '';
    let selectedCmd = req.command || 'ref';
    let selectedTarget = req.target ?? '';
    let query = '';

    const head = document.createElement('div');
    head.className = 'palimtex-picker-head';
    const title = document.createElement('strong');
    title.textContent = req.title ?? 'Reference Picker';

    const cmdSelect = document.createElement('select');
    cmdSelect.className = 'palimtex-picker-select';
    for (const v of new Set([selectedCmd, ...REF_VARIANTS])) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = `\\${v}`;
      if (v === selectedCmd) opt.selected = true;
      cmdSelect.appendChild(opt);
    }
    head.append(title, cmdSelect);
    root.appendChild(head);

    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'palimtex-picker-input';
    searchInput.placeholder = 'Search label key, section title, figure/table caption, or file...';
    root.appendChild(searchInput);

    const resultsList = document.createElement('div');
    resultsList.className = 'palimtex-picker-results';
    root.appendChild(resultsList);

    const preview = document.createElement('pre');
    preview.className = 'palimtex-picker-preview';
    root.appendChild(preview);

    const actions = document.createElement('div');
    actions.className = 'palimtex-picker-actions';
    if (req.canGoBack && req.onBack) {
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.textContent = '← Commands';
      backBtn.addEventListener('click', () => {
        const draft = {
          command: selectedCmd,
          ...(selectedTarget ? { target: selectedTarget } : {}),
        };
        close();
        req.onBack!(draft);
      });
      actions.appendChild(backBtn);
    }
    if (req.allowRawFallback && req.onRawFallback) {
      const rawBtn = document.createElement('button');
      rawBtn.type = 'button';
      rawBtn.textContent = 'Raw LaTeX';
      rawBtn.addEventListener('click', () => {
        close();
        req.onRawFallback!();
      });
      actions.appendChild(rawBtn);
    }
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => {
      close();
      req.onCancel?.();
    });
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'primary';
    confirmBtn.textContent = req.confirmLabel ?? 'Insert';
    actions.append(cancelBtn, confirmBtn);
    root.appendChild(actions);

    const syncPreview = () => {
      preview.textContent = selectedTarget
        ? formatReferenceCommand({ command: selectedCmd, target: selectedTarget })
        : `\\${selectedCmd}{...}`;
      confirmBtn.disabled = !selectedTarget.trim();
    };

    const refreshResults = () => {
      resultsList.innerHTML = '';
      const hits = searchLabelEntries(req.index.labels, query).slice(0, 50);
      if (hits.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'palimtex-picker-muted';
        empty.style.padding = '8px';
        empty.textContent = 'No matching \\label{...} targets found.';
        resultsList.appendChild(empty);
        return;
      }

      for (const lbl of hits) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `palimtex-picker-item${lbl.key === selectedTarget ? ' selected' : ''}`;

        const topRow = document.createElement('div');
        topRow.className = 'palimtex-picker-item-title';
        topRow.textContent = lbl.key;

        const metaRow = document.createElement('div');
        metaRow.className = 'palimtex-picker-item-meta';
        metaRow.textContent = `${lbl.kind[0]!.toUpperCase() + lbl.kind.slice(1)} — ${lbl.title}`;

        const subRow = document.createElement('div');
        subRow.className = 'palimtex-picker-item-sub';
        subRow.textContent = lbl.relPath;

        item.append(topRow, metaRow, subRow);
        item.addEventListener('click', () => {
          selectedTarget = lbl.key;
          refreshResults();
          syncPreview();
        });
        item.addEventListener('dblclick', () => {
          selectedTarget = lbl.key;
          confirmBtn.click();
        });
        resultsList.appendChild(item);
      }
    };

    cmdSelect.addEventListener('change', () => {
      selectedCmd = cmdSelect.value;
      syncPreview();
    });
    searchInput.addEventListener('input', () => {
      query = searchInput.value;
      refreshResults();
    });
    confirmBtn.addEventListener('click', () => {
      if (!selectedTarget.trim()) return;
      const out = {
        latex: formatReferenceCommand({ command: selectedCmd, target: selectedTarget }),
        command: selectedCmd,
        target: selectedTarget.trim(),
      };
      close();
      req.onConfirm(out);
    });
    root.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close();
        req.onCancel?.();
      } else if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && !confirmBtn.disabled) {
        ev.preventDefault();
        confirmBtn.click();
      }
    });

    refreshResults();
    syncPreview();
    requestAnimationFrame(() => searchInput.focus());
  };

  const renderTextParam = (req: Extract<ParameterPickerRequest, { kind: 'text' }>) => {
    root.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'palimtex-picker-head';
    const title = document.createElement('strong');
    title.textContent = req.title;
    head.appendChild(title);
    root.appendChild(head);

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'palimtex-picker-input';
    input.placeholder = req.placeholder;
    input.value = req.initialValue ?? '';
    root.appendChild(input);

    const preview = document.createElement('pre');
    preview.className = 'palimtex-picker-preview';
    root.appendChild(preview);

    const actions = document.createElement('div');
    actions.className = 'palimtex-picker-actions';
    if (req.canGoBack && req.onBack) {
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.textContent = '← Commands';
      backBtn.addEventListener('click', () => {
        const val = input.value;
        close();
        req.onBack!({ value: val });
      });
      actions.appendChild(backBtn);
    }
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => {
      close();
      req.onCancel?.();
    });
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'primary';
    confirmBtn.textContent = req.confirmLabel ?? 'Insert';
    actions.append(cancelBtn, confirmBtn);
    root.appendChild(actions);

    const sync = () => {
      const val = input.value;
      preview.textContent = req.formatLatex(val);
      confirmBtn.disabled = !val.trim();
    };
    input.addEventListener('input', sync);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !confirmBtn.disabled) {
        ev.preventDefault();
        confirmBtn.click();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        close();
        req.onCancel?.();
      }
    });
    confirmBtn.addEventListener('click', () => {
      const value = input.value.trim();
      if (!value) return;
      const latex = req.formatLatex(value);
      close();
      req.onConfirm({ latex, value });
    });

    sync();
    requestAnimationFrame(() => input.focus());
  };

  const renderEnvironment = (req: Extract<ParameterPickerRequest, { kind: 'environment' }>) => {
    root.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'palimtex-picker-head';
    const title = document.createElement('strong');
    title.textContent = req.title ?? 'Insert Environment (\\begin{...})';
    head.appendChild(title);
    root.appendChild(head);

    const list = document.createElement('div');
    list.className = 'palimtex-picker-results';
    const envs: Array<{
      env: 'equation' | 'itemize' | 'enumerate' | 'figure';
      label: string;
      desc: string;
      snippet: string;
    }> = [
      {
        env: 'equation',
        label: '\\begin{equation}',
        desc: 'Numbered display math equation block',
        snippet: '\\begin{equation}\n  x = y\n\\end{equation}',
      },
      {
        env: 'itemize',
        label: '\\begin{itemize}',
        desc: 'Bulleted list',
        snippet: '\\begin{itemize}\n  \\item First point\n\\end{itemize}',
      },
      {
        env: 'enumerate',
        label: '\\begin{enumerate}',
        desc: 'Numbered list',
        snippet: '\\begin{enumerate}\n  \\item First step\n\\end{enumerate}',
      },
      {
        env: 'figure',
        label: '\\begin{figure}',
        desc: 'Open structured Figure card / asset picker',
        snippet: '',
      },
    ];
    for (const itemSpec of envs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'palimtex-picker-item';
      const t = document.createElement('div');
      t.className = 'palimtex-picker-item-title';
      t.textContent = itemSpec.label;
      const m = document.createElement('div');
      m.className = 'palimtex-picker-item-meta';
      m.textContent = itemSpec.desc;
      btn.append(t, m);
      btn.addEventListener('click', () => {
        close();
        req.onConfirmEnv(itemSpec.env, itemSpec.snippet);
      });
      list.appendChild(btn);
    }
    root.appendChild(list);

    const actions = document.createElement('div');
    actions.className = 'palimtex-picker-actions';
    if (req.canGoBack && req.onBack) {
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.textContent = '← Commands';
      backBtn.addEventListener('click', () => {
        close();
        req.onBack!();
      });
      actions.appendChild(backBtn);
    }
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => {
      close();
      req.onCancel?.();
    });
    actions.appendChild(cancelBtn);
    root.appendChild(actions);
    root.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close();
        req.onCancel?.();
      }
    });
  };

  return {
    open(req, anchorRect) {
      activeReq = req;
      if (req.kind === 'citation') renderCitation(req);
      else if (req.kind === 'reference') renderReference(req);
      else if (req.kind === 'text') renderTextParam(req);
      else renderEnvironment(req);
      positionSmart(anchorRect);
    },
    close,
    isOpen() {
      return activeReq !== null && root.style.display !== 'none';
    },
    updateIndex(index) {
      if (!activeReq) return;
      if (activeReq.kind === 'citation') {
        activeReq = { ...activeReq, index };
        renderCitation(activeReq);
      } else if (activeReq.kind === 'reference') {
        activeReq = { ...activeReq, index };
        renderReference(activeReq);
      }
    },
  };
}
