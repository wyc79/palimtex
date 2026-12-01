import './styles.css';
import type {
  SidebarCommentItem,
  SidebarCommentSurface,
  SidebarFilter,
  SidebarHostToWebviewMessage,
  SidebarSnapshot,
  SidebarWebviewToHostMessage,
} from './protocol.js';

interface VsCodeApiLike {
  postMessage(msg: SidebarWebviewToHostMessage): void;
}
declare function acquireVsCodeApi(): VsCodeApiLike;

type SidebarTab = 'open' | 'verify' | 'history';

const SURFACE_LABELS: Record<SidebarCommentSurface, string> = {
  doc: 'Doc',
  pdf: 'PDF',
  pdf_only: 'PDF-only',
  external_pdf: 'External PDF',
};

/** A card listed among history (closed): offers Reopen rather than Resolve. */
const isClosedItem = (c: SidebarCommentItem) => c.canReopen || c.status === 'deleted';

export function mountSidebarWebview(mountEl: HTMLElement): void {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined;
  let snapshot: SidebarSnapshot | null = null;
  let activeTab: SidebarTab = 'open';
  let surfaceFilter: SidebarFilter = 'all';
  let searchQuery = '';
  let searchDebounce: ReturnType<typeof setTimeout> | null = null;

  const root = document.createElement('div');
  root.className = 'ptx-sb';

  const header = document.createElement('div');
  header.className = 'ptx-sb-header';
  const roundRow = document.createElement('div');
  roundRow.className = 'ptx-sb-round-row';
  const roundLabel = document.createElement('strong');
  roundLabel.textContent = 'PalimTeX Review';
  const roundActionBtn = document.createElement('button');
  roundRow.append(roundLabel, roundActionBtn);

  const actionBar = document.createElement('div');
  actionBar.className = 'ptx-sb-actions';
  const pdfBtn = document.createElement('button');
  pdfBtn.textContent = 'PDF View';
  pdfBtn.addEventListener('click', () => vscode?.postMessage({ type: 'pdf.open' }));

  const importPdfBtn = document.createElement('button');
  importPdfBtn.textContent = 'Import PDF';
  importPdfBtn.addEventListener('click', () =>
    vscode?.postMessage({ type: 'pdf.importAnnotations' }),
  );

  const verifyBtn = document.createElement('button');
  verifyBtn.textContent = 'Verify';
  verifyBtn.addEventListener('click', () => vscode?.postMessage({ type: 'verify.run' }));

  const refreshBtn = document.createElement('button');
  refreshBtn.textContent = '↻';
  refreshBtn.title = 'Refresh sidebar state';
  refreshBtn.addEventListener('click', () =>
    vscode?.postMessage({ type: 'sidebar.refresh', searchQuery }),
  );
  actionBar.append(pdfBtn, importPdfBtn, verifyBtn, refreshBtn);
  header.append(roundRow, actionBar);

  const alertStrip = document.createElement('div');
  alertStrip.className = 'ptx-sb-alert';
  alertStrip.style.display = 'none';

  const tabsBar = document.createElement('div');
  tabsBar.className = 'ptx-sb-tabs';
  const tabOpenBtn = document.createElement('button');
  const tabVerifyBtn = document.createElement('button');
  const tabHistoryBtn = document.createElement('button');
  tabsBar.append(tabOpenBtn, tabVerifyBtn, tabHistoryBtn);

  const body = document.createElement('div');
  body.className = 'ptx-sb-body';

  root.append(header, alertStrip, tabsBar, body);
  mountEl.innerHTML = '';
  mountEl.appendChild(root);

  /**
   * Make To-do: a type picker (none, the three types, or the person's own words) and the
   * button. On an agent's tagged comment the button is highlighted and the type pre-filled.
   */
  function renderMakeTodo(c: SidebarCommentItem): HTMLElement {
    const row = document.createElement('div');
    row.className = `ptx-sb-make-todo${c.suggestedTodoType ? ' suggested' : ''}`;
    const select = document.createElement('select');
    select.className = 'ptx-sb-todo-type';
    select.title = 'To-do type';
    const options: Array<[string, string]> = [
      ['', 'No type'],
      ...(snapshot?.todoTypes ?? []).map((t): [string, string] => [t.id, t.label]),
      ['custom', 'Custom…'],
    ];
    for (const [value, label] of options) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.value = c.suggestedTodoType ?? '';
    const custom = document.createElement('input');
    custom.className = 'ptx-sb-todo-custom';
    custom.placeholder = 'Your own type';
    custom.style.display = 'none';
    select.addEventListener('change', () => {
      custom.style.display = select.value === 'custom' ? '' : 'none';
      if (select.value === 'custom') custom.focus();
    });
    const make = document.createElement('button');
    make.textContent = 'Make To-do';
    if (c.suggestedTodoType) {
      make.className = 'primary';
      const label = snapshot?.todoTypes.find((t) => t.id === c.suggestedTodoType)?.label;
      make.title = `${c.author} suggests a to-do: ${label ?? c.suggestedTodoType}`;
    } else {
      make.title = 'Turn this comment into a to-do';
    }
    make.addEventListener('click', () => {
      const todoType = select.value === 'custom' ? custom.value.trim() : select.value;
      if (select.value === 'custom' && !todoType) {
        custom.focus();
        return;
      }
      vscode?.postMessage({
        type: 'comment.makeTodo',
        commentId: c.commentId,
        ...(todoType ? { todoType } : {}),
      });
    });
    row.append(select, custom, make);
    return row;
  }

  function renderCommentCard(c: SidebarCommentItem, isHistory: boolean): HTMLElement {
    const card = document.createElement('div');
    card.className = `ptx-sb-card${c.isTodo ? ' ptx-sb-todo' : ''}${c.done ? ' done' : ''}`;
    card.dataset.commentId = c.commentId;
    card.title = 'Click to show it where it was made';
    // Clicking the card (not its controls) shows the comment where it was made.
    card.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('button, input, select, textarea, label')) return;
      vscode?.postMessage({ type: 'comment.locate', commentId: c.commentId });
    });

    const head = document.createElement('div');
    head.className = 'ptx-sb-card-head';
    const title = document.createElement('strong');
    title.textContent = `${c.commentId} · ${c.author}`;
    if (c.isTodo) {
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'ptx-sb-todo-check';
      check.checked = Boolean(c.done);
      check.title = c.done ? 'Done: uncheck to reopen' : 'Mark done';
      check.setAttribute('aria-label', check.title);
      check.addEventListener('change', () => {
        vscode?.postMessage({
          type: check.checked ? 'comment.resolve' : 'comment.reopen',
          commentId: c.commentId,
        });
      });
      const titleWrap = document.createElement('span');
      titleWrap.className = 'ptx-sb-todo-title';
      titleWrap.append(check, title);
      head.appendChild(titleWrap);
    } else {
      head.appendChild(title);
    }
    const pill = document.createElement('span');
    pill.className = `ptx-sb-pill${c.anchorStatus === 'ambiguous' || c.anchorStatus === 'orphaned' ? ' warn' : ''}`;
    pill.textContent = c.isTodo
      ? `To-do · ${c.todoLabel ?? 'To-do'}${c.done ? ' · done' : ''}`
      : `${SURFACE_LABELS[c.surface]} · ${c.status}${c.anchorStatus === 'ambiguous' ? ' · Ambiguous' : ''}`;
    head.appendChild(pill);
    card.appendChild(head);

    const origin = document.createElement('div');
    origin.className = 'ptx-sb-origin';
    origin.textContent = c.origin;
    card.appendChild(origin);

    if (c.quote) {
      const q = document.createElement('div');
      q.className = 'ptx-sb-quote';
      q.textContent = `"${c.quote.slice(0, 110)}${c.quote.length > 110 ? '...' : ''}"`;
      card.appendChild(q);
    }

    const bodyEl = document.createElement('div');
    bodyEl.textContent = c.body;
    card.appendChild(bodyEl);

    const meta = document.createElement('div');
    meta.className = 'ptx-sb-meta';
    meta.textContent = [
      c.relPath,
      c.page ? `p.${c.page}` : undefined,
      c.externalSource,
      c.supersededByCommentId ? `Superseded by ${c.supersededByCommentId}` : undefined,
      c.replies.length > 0
        ? `${c.replies.length} repl${c.replies.length === 1 ? 'y' : 'ies'}`
        : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    if (meta.textContent) card.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'ptx-sb-actions';

    if (c.relPath) {
      const docBtn = document.createElement('button');
      docBtn.textContent = 'Doc';
      docBtn.addEventListener('click', () => {
        vscode?.postMessage({
          type: 'reveal.doc',
          relPath: c.relPath!,
          from: c.from,
          to: c.to,
          commentId: c.commentId,
        });
      });
      const srcBtn = document.createElement('button');
      srcBtn.textContent = 'Source';
      srcBtn.addEventListener('click', () => {
        vscode?.postMessage({ type: 'jump.source', relPath: c.relPath!, offset: c.from });
      });
      actions.append(docBtn, srcBtn);
    }
    if (c.page || c.relPath) {
      const pdfLoc = document.createElement('button');
      pdfLoc.textContent = 'PDF';
      pdfLoc.addEventListener('click', () => {
        vscode?.postMessage({
          type: 'reveal.pdf',
          relPath: c.relPath,
          offset: c.from,
          page: c.page,
          commentId: c.commentId,
        });
      });
      actions.appendChild(pdfLoc);
    }

    if (!isHistory) {
      const resBtn = document.createElement('button');
      resBtn.textContent = 'Resolve';
      resBtn.addEventListener('click', () => {
        vscode?.postMessage({ type: 'comment.resolve', commentId: c.commentId });
      });
      const delBtn = document.createElement('button');
      delBtn.className = 'ptx-sb-trash-btn';
      delBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.2h11"/><path d="M6 4.2V2.7c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.5"/><path d="M3.8 4.2l.7 8.4c0 .5.4.9.9.9h5.2c.5 0 .9-.4.9-.9l.7-8.4"/><path d="M6.5 6.8v4.3"/><path d="M9.5 6.8v4.3"/></svg>`;
      delBtn.setAttribute('aria-label', 'Delete comment');
      delBtn.title = 'Delete comment';
      delBtn.addEventListener('click', () => {
        vscode?.postMessage({ type: 'comment.delete', commentId: c.commentId });
      });
      // A to-do is marked done with its checkbox.
      if (!c.isTodo) actions.appendChild(resBtn);
      actions.appendChild(delBtn);
    } else if (!c.isTodo) {
      if (c.canReopen) {
        const reoBtn = document.createElement('button');
        reoBtn.textContent = 'Reopen';
        reoBtn.addEventListener('click', () => {
          vscode?.postMessage({ type: 'comment.reopen', commentId: c.commentId });
        });
        actions.appendChild(reoBtn);
      }
      if (c.canSupersede) {
        const supBtn = document.createElement('button');
        supBtn.textContent = 'Supersede';
        supBtn.addEventListener('click', () => {
          vscode?.postMessage({ type: 'comment.supersede', commentId: c.commentId });
        });
        actions.appendChild(supBtn);
      }
    }

    card.appendChild(actions);
    if (!isHistory && !c.isTodo) card.appendChild(renderMakeTodo(c));
    return card;
  }

  /** The comments one filter lists: to-dos open and done, or From another PDF. */
  function filteredComments(s: SidebarSnapshot): SidebarCommentItem[] {
    if (surfaceFilter === 'all') return s.openComments;
    if (surfaceFilter === 'todos') {
      return [
        ...s.openComments.filter((c) => c.isTodo),
        ...s.historicalComments.filter((c) => c.isTodo),
      ];
    }
    if (surfaceFilter === 'other_pdf') return s.openComments.filter((c) => c.fromOtherPdf);
    return s.openComments.filter((c) => c.surface === surfaceFilter);
  }

  function render(): void {
    if (!snapshot) {
      body.innerHTML = '<div class="ptx-sb-empty">Loading PalimTeX review state...</div>';
      return;
    }

    roundLabel.textContent = snapshot.activeRound
      ? `${snapshot.activeRound.roundId}${snapshot.activeRound.name ? ` · ${snapshot.activeRound.name}` : ''}`
      : 'No Active Round';
    roundActionBtn.textContent = snapshot.activeRound ? 'Complete Round' : 'Start Round';
    roundActionBtn.className = snapshot.activeRound ? '' : 'primary';
    roundActionBtn.onclick = () => {
      if (snapshot?.activeRound) {
        vscode?.postMessage({ type: 'round.complete', roundId: snapshot.activeRound.roundId });
      } else {
        vscode?.postMessage({ type: 'round.start' });
      }
    };

    const alerts: string[] = [];
    if (snapshot.conflicts.length > 0) {
      alerts.push(`${snapshot.conflicts.length} conflict(s)`);
    }
    if (snapshot.unsavedDirtyPaths.length > 0) {
      alerts.push(`${snapshot.unsavedDirtyPaths.length} unsaved buffer(s)`);
    }
    const errCount = snapshot.verifyReport?.summary.errors ?? 0;
    if (errCount > 0) {
      alerts.push(`${errCount} verification error(s)`);
    }
    if (alerts.length > 0) {
      alertStrip.textContent = `Attention: ${alerts.join(' · ')}`;
      alertStrip.style.display = 'block';
    } else {
      alertStrip.style.display = 'none';
    }

    const pendingRevCount = snapshot.pendingBatches.reduce((n, b) => n + b.revisions.length, 0);
    tabOpenBtn.textContent = `Open (${snapshot.openComments.length}/${pendingRevCount})`;
    tabVerifyBtn.textContent = `Verify (${snapshot.verifyReport?.findings.length ?? 0})`;
    tabHistoryBtn.textContent = `History (${snapshot.rounds.length})`;
    tabOpenBtn.className = activeTab === 'open' ? 'active' : '';
    tabVerifyBtn.className = activeTab === 'verify' ? 'active' : '';
    tabHistoryBtn.className = activeTab === 'history' ? 'active' : '';

    body.innerHTML = '';

    if (activeTab === 'open') {
      const filters = document.createElement('div');
      filters.className = 'ptx-sb-filters';
      const otherPdfCount = snapshot.openComments.filter((c) => c.fromOtherPdf).length;
      for (const [key, label] of [
        ['all', 'All'],
        ['todos', `To-dos (${snapshot.todoCounts.open} open · ${snapshot.todoCounts.done} done)`],
        ['doc', 'Doc'],
        ['pdf', 'PDF'],
        ['pdf_only', 'PDF-only'],
        ['external_pdf', 'External'],
        ['other_pdf', `From another PDF (${otherPdfCount})`],
      ] as Array<[SidebarFilter, string]>) {
        const b = document.createElement('button');
        b.textContent = label;
        b.dataset.filter = key;
        if (surfaceFilter === key) b.className = 'active';
        b.addEventListener('click', () => {
          surfaceFilter = key;
          render();
        });
        filters.appendChild(b);
      }
      body.appendChild(filters);

      const cTitle = document.createElement('div');
      cTitle.className = 'ptx-sb-section-title';
      const listed = filteredComments(snapshot);
      cTitle.textContent =
        surfaceFilter === 'todos'
          ? `To-dos (${listed.length})`
          : surfaceFilter === 'other_pdf'
            ? `From another PDF (${listed.length})`
            : `Open Comments (${listed.length})`;
      body.appendChild(cTitle);
      if (surfaceFilter === 'other_pdf' && listed.length > 0) {
        const note = document.createElement('div');
        note.className = 'ptx-sb-meta';
        note.textContent =
          'PDF comments not known to be on any document’s PDF (older records); they are not drawn on a PDF.';
        body.appendChild(note);
      }

      if (listed.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ptx-sb-empty';
        empty.textContent =
          surfaceFilter === 'todos' ? 'No to-dos yet.' : 'No open comments in this filter.';
        body.appendChild(empty);
      } else {
        for (const c of listed) {
          body.appendChild(renderCommentCard(c, isClosedItem(c)));
        }
      }

      const bTitle = document.createElement('div');
      bTitle.className = 'ptx-sb-section-title';
      bTitle.textContent = `Pending Revision Batches (${snapshot.pendingBatches.length})`;
      body.appendChild(bTitle);

      if (snapshot.pendingBatches.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ptx-sb-empty';
        empty.textContent = 'No pending revision batches.';
        body.appendChild(empty);
      } else {
        for (const batch of snapshot.pendingBatches) {
          const bCard = document.createElement('div');
          bCard.className = 'ptx-sb-card';
          const bHead = document.createElement('div');
          bHead.className = 'ptx-sb-card-head';
          const bTitleEl = document.createElement('strong');
          bTitleEl.textContent = `${batch.batchId} · ${batch.name}`;
          const acceptBatchBtn = document.createElement('button');
          acceptBatchBtn.className = 'primary';
          acceptBatchBtn.textContent = 'Accept Batch';
          acceptBatchBtn.addEventListener('click', () => {
            vscode?.postMessage({ type: 'batch.accept', batchId: batch.batchId });
          });
          bHead.append(bTitleEl, acceptBatchBtn);

          const bMeta = document.createElement('div');
          bMeta.className = 'ptx-sb-meta';
          bMeta.textContent = `${batch.origin} · ${batch.provenance.agentName ?? batch.provenance.author}${batch.provenance.sessionId ? ` · ${batch.provenance.sessionId}` : ''}`;
          bCard.append(bHead, bMeta);

          for (const rev of batch.revisions) {
            const rBox = document.createElement('div');
            rBox.className = 'ptx-sb-card';
            const rHead = document.createElement('div');
            rHead.className = 'ptx-sb-card-head';
            const rId = document.createElement('strong');
            rId.textContent = `${rev.revisionId} (${rev.status})`;
            const rPill = document.createElement('span');
            rPill.className = `ptx-sb-pill${rev.status === 'conflicting' ? ' warn' : ''}`;
            rPill.textContent = rev.relPath ?? 'asset';
            rHead.append(rId, rPill);

            const rExp = document.createElement('div');
            rExp.textContent = rev.explanation || 'Pending revision';
            rBox.append(rHead, rExp);

            if (rev.citedHistoryIds.length > 0) {
              const cited = document.createElement('div');
              cited.className = 'ptx-sb-meta';
              cited.textContent = `Cited history: ${rev.citedHistoryIds.join(', ')}`;
              rBox.appendChild(cited);
            }
            if (rev.assetFiles?.length) {
              const files = document.createElement('div');
              files.className = 'ptx-sb-meta';
              files.textContent = `Figure files: ${rev.assetFiles
                .map(
                  (file) => `${file.relPath} (${file.kind === 'import_new' ? 'new' : 'replaced'})`,
                )
                .join(', ')}${rev.groupId ? ' · accepted together with its group' : ''}`;
              rBox.appendChild(files);
            }
            if (rev.diffPreview) {
              const pre = document.createElement('pre');
              pre.className = 'ptx-sb-diff';
              pre.textContent = rev.diffPreview;
              rBox.appendChild(pre);
            }
            const rActs = document.createElement('div');
            rActs.className = 'ptx-sb-actions';
            const acc = document.createElement('button');
            acc.className = 'primary';
            acc.textContent = 'Accept';
            acc.addEventListener('click', () => {
              vscode?.postMessage({ type: 'revision.accept', revisionIds: [rev.revisionId] });
            });
            const rej = document.createElement('button');
            rej.textContent = 'Reject';
            rej.addEventListener('click', () => {
              vscode?.postMessage({ type: 'revision.reject', revisionId: rev.revisionId });
            });
            rActs.append(acc, rej);
            if (rev.relPath) {
              const docB = document.createElement('button');
              docB.textContent = 'Doc';
              docB.addEventListener('click', () => {
                vscode?.postMessage({
                  type: 'reveal.doc',
                  relPath: rev.relPath!,
                  from: rev.from,
                  to: rev.to,
                  revisionId: rev.revisionId,
                });
              });
              const pdfB = document.createElement('button');
              pdfB.textContent = 'PDF';
              pdfB.addEventListener('click', () => {
                vscode?.postMessage({
                  type: 'reveal.pdf',
                  relPath: rev.relPath,
                  offset: rev.from,
                  revisionId: rev.revisionId,
                });
              });
              rActs.append(docB, pdfB);
            }
            rBox.appendChild(rActs);
            bCard.appendChild(rBox);
          }
          body.appendChild(bCard);
        }
      }
    } else if (activeTab === 'verify') {
      const rep = snapshot.verifyReport;
      const summary = document.createElement('div');
      summary.className = 'ptx-sb-card';
      summary.textContent = rep
        ? `${rep.ok ? 'PASS' : 'ISSUES FOUND'} · ${rep.summary.filesChecked} file(s), ${rep.summary.errors} error(s), ${rep.summary.warnings} warning(s)`
        : 'Verification has not run yet.';
      body.appendChild(summary);

      for (const f of rep?.findings ?? []) {
        const card = document.createElement('div');
        card.className = 'ptx-sb-card';
        const head = document.createElement('div');
        head.className = 'ptx-sb-card-head';
        const code = document.createElement('strong');
        code.textContent = f.code;
        const sev = document.createElement('span');
        sev.className = `ptx-sb-pill${f.severity === 'error' ? ' warn' : ''}`;
        sev.textContent = f.severity;
        head.append(code, sev);
        const msg = document.createElement('div');
        msg.textContent = f.message;
        card.append(head, msg);
        if (f.relPath) {
          const acts = document.createElement('div');
          acts.className = 'ptx-sb-actions';
          const srcB = document.createElement('button');
          srcB.textContent = f.relPath;
          srcB.addEventListener('click', () => {
            vscode?.postMessage({ type: 'jump.source', relPath: f.relPath!, offset: 0 });
          });
          acts.appendChild(srcB);
          card.appendChild(acts);
        }
        body.appendChild(card);
      }
    } else {
      const searchInput = document.createElement('input');
      searchInput.className = 'ptx-sb-search';
      searchInput.placeholder = 'Search rounds, comments, rejected revisions...';
      searchInput.value = searchQuery;
      searchInput.addEventListener('input', () => {
        searchQuery = searchInput.value;
        if (searchDebounce) clearTimeout(searchDebounce);
        searchDebounce = setTimeout(() => {
          vscode?.postMessage({ type: 'history.search', query: searchQuery });
        }, 180);
      });
      body.appendChild(searchInput);

      if (snapshot.searchHits.length > 0) {
        const hTitle = document.createElement('div');
        hTitle.className = 'ptx-sb-section-title';
        hTitle.textContent = `Search Matches (${snapshot.searchHits.length})`;
        body.appendChild(hTitle);
        for (const hit of snapshot.searchHits) {
          const card = document.createElement('div');
          card.className = 'ptx-sb-card';
          const head = document.createElement('div');
          head.className = 'ptx-sb-card-head';
          const id = document.createElement('strong');
          id.textContent = `${hit.id} (${hit.kind})`;
          const st = document.createElement('span');
          st.className = 'ptx-sb-pill';
          st.textContent = hit.status;
          head.append(id, st);
          const snip = document.createElement('div');
          snip.textContent = hit.snippet;
          card.append(head, snip);
          body.appendChild(card);
        }
      }

      const rTitle = document.createElement('div');
      rTitle.className = 'ptx-sb-section-title';
      rTitle.textContent = `Rounds (${snapshot.rounds.length})`;
      body.appendChild(rTitle);
      for (const rnd of [...snapshot.rounds].reverse()) {
        const card = document.createElement('div');
        card.className = 'ptx-sb-card';
        card.textContent = `${rnd.roundId}${rnd.name ? ` · ${rnd.name}` : ''} (${rnd.status})`;
        body.appendChild(card);
      }

      const hcTitle = document.createElement('div');
      hcTitle.className = 'ptx-sb-section-title';
      hcTitle.textContent = `Resolved / Superseded Comments (${snapshot.historicalComments.length})`;
      body.appendChild(hcTitle);
      for (const c of snapshot.historicalComments) {
        body.appendChild(renderCommentCard(c, true));
      }

      const hrTitle = document.createElement('div');
      hrTitle.className = 'ptx-sb-section-title';
      hrTitle.textContent = `Rejected / Superseded Revisions (${snapshot.historicalRevisions.length})`;
      body.appendChild(hrTitle);
      for (const rev of snapshot.historicalRevisions) {
        const card = document.createElement('div');
        card.className = 'ptx-sb-card';
        const head = document.createElement('div');
        head.className = 'ptx-sb-card-head';
        const title = document.createElement('strong');
        title.textContent = `${rev.revisionId} (${rev.status})`;
        const pill = document.createElement('span');
        pill.className = 'ptx-sb-pill';
        pill.textContent = rev.relPath ?? rev.batchId;
        head.append(title, pill);
        const bodyTxt = document.createElement('div');
        bodyTxt.textContent = rev.explanation;
        card.append(head, bodyTxt);
        if (rev.decisionReason) {
          const reason = document.createElement('div');
          reason.className = 'ptx-sb-meta';
          reason.textContent = `Reason: ${rev.decisionReason}`;
          card.appendChild(reason);
        }
        body.appendChild(card);
      }
    }
  }

  tabOpenBtn.addEventListener('click', () => {
    activeTab = 'open';
    render();
  });
  tabVerifyBtn.addEventListener('click', () => {
    activeTab = 'verify';
    render();
  });
  tabHistoryBtn.addEventListener('click', () => {
    activeTab = 'history';
    render();
  });

  window.addEventListener('message', (ev: MessageEvent) => {
    const msg = ev.data as SidebarHostToWebviewMessage | undefined;
    if (!msg) return;
    if (msg.type === 'sidebar.snapshot') {
      snapshot = msg.snapshot;
      render();
    } else if (msg.type === 'sidebar.error') {
      alertStrip.textContent = msg.message;
      alertStrip.style.display = 'block';
    } else if (msg.type === 'sidebar.filter') {
      activeTab = 'open';
      surfaceFilter = msg.filter;
      render();
    }
  });

  render();
  vscode?.postMessage({ type: 'sidebar.ready' });
}

if (typeof document !== 'undefined') {
  const mount = document.getElementById('app') ?? document.body;
  if (mount) {
    mountSidebarWebview(mount);
  }
}
