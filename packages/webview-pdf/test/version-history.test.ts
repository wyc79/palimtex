import { describe, expect, it } from 'vitest';
import {
  type PdfCheckpoint,
  type PdfHistoryBuild,
  type PdfVersionStatus,
  checkpointRows,
  describeMakeOriginal,
  describePdfVersionStatus,
  groupPdfBuildHistory,
  textVersionRows,
} from '@palimtex/webview-pdf';

function build(overrides: Partial<PdfHistoryBuild> & { buildId: string }): PdfHistoryBuild {
  return {
    buildType: 'canonical',
    publishedAt: '2026-11-30T12:00:00.000Z',
    isLatest: false,
    pinned: false,
    protectedBy: [],
    availability: 'available',
    annotationCount: 0,
    ...overrides,
  };
}

function status(overrides: Partial<PdfVersionStatus> = {}): PdfVersionStatus {
  return {
    buildId: 'BLD-0002',
    publishedAt: '2026-11-29T08:05:00.000Z',
    isLatestForStream: true,
    matchesCurrentSource: true,
    artifactAvailability: 'available',
    ...overrides,
  };
}

describe('PDF version history model (Task 5)', () => {
  it('groups builds by UTC date, newest first, with Today/Yesterday labels', () => {
    const groups = groupPdfBuildHistory(
      [
        build({ buildId: 'BLD-0001', publishedAt: '2026-11-27T22:10:00.000Z' }),
        build({ buildId: 'BLD-0003', publishedAt: '2026-11-30T00:10:00.000Z' }),
        build({ buildId: 'BLD-0002', publishedAt: '2026-11-29T23:59:00.000Z' }),
        build({ buildId: 'BLD-0004', publishedAt: '2026-11-30T09:45:00.000Z', isLatest: true }),
      ],
      '2026-11-30T10:00:00.000Z',
    );

    expect(groups.map((group) => [group.dateKey, group.label])).toEqual([
      ['2026-11-30', 'Today'],
      ['2026-11-29', 'Yesterday'],
      ['2026-11-27', '2026-11-27'],
    ]);
    expect(groups[0]!.rows.map((row) => [row.buildId, row.timeLabel])).toEqual([
      ['BLD-0004', '09:45 UTC'],
      ['BLD-0003', '00:10 UTC'],
    ]);
  });

  it('labels latest/archived builds, annotation counts, pins, protection, and missing artifacts', () => {
    const [group] = groupPdfBuildHistory(
      [
        build({ buildId: 'BLD-0005', isLatest: true, annotationCount: 1 }),
        build({ buildId: 'BLD-0004', pinned: true, annotationCount: 2, protectedBy: ['pinned'] }),
        build({
          buildId: 'BLD-0003',
          protectedBy: ['annotation', 'recent_retention'],
          annotationCount: 3,
        }),
        build({ buildId: 'BLD-0002', protectedBy: ['recent_retention'] }),
        build({ buildId: 'BLD-0001', availability: 'removed' }),
      ],
      '2026-11-30T13:00:00.000Z',
    );
    const rows = new Map(group!.rows.map((row) => [row.buildId, row]));

    expect(rows.get('BLD-0005')).toMatchObject({
      badges: ['Latest'],
      annotationLabel: '1 note',
      openable: true,
    });
    expect(rows.get('BLD-0004')).toMatchObject({
      badges: ['Archived', 'Pinned'],
      annotationLabel: '2 notes',
    });
    expect(rows.get('BLD-0003')!.badges).toEqual(['Archived', 'Protected']);
    expect(rows.get('BLD-0003')!.protectionTitle).toContain('annotations');
    expect(rows.get('BLD-0002')!.badges).toEqual(['Archived']);
    expect(rows.get('BLD-0002')!.annotationLabel).toBeUndefined();
    expect(rows.get('BLD-0001')).toMatchObject({
      badges: ['Archived', 'Removed'],
      openable: false,
    });
  });

  it('one that a cleanup removed can be opened, and compared with, while it is not deleted yet', () => {
    const [group] = groupPdfBuildHistory(
      [build({ buildId: 'BLD-0001', availability: 'removed', isHeld: true })],
      '2026-11-30T13:00:00.000Z',
    );
    expect(group!.rows[0]).toMatchObject({
      badges: ['Archived', 'Removed, can still be opened'],
      openable: true,
      redlineAgainst: 'BLD-0001',
    });
  });

  it('shows exactly one banner by priority: unavailable, archived, outdated, then current', () => {
    const missingArchived = describePdfVersionStatus(
      status({
        artifactAvailability: 'missing',
        isLatestForStream: false,
        matchesCurrentSource: false,
      }),
    );
    expect(missingArchived.tone).toBe('error');
    expect(missingArchived.action).toBe('openLatest');

    const missingLatest = describePdfVersionStatus(status({ artifactAvailability: 'corrupt' }));
    expect(missingLatest.tone).toBe('error');
    expect(missingLatest.action).toBe('recompile');

    const archived = describePdfVersionStatus(
      status({ isLatestForStream: false, matchesCurrentSource: false }),
    );
    expect(archived).toMatchObject({ tone: 'info', action: 'openLatest' });
    expect(archived.message).toContain('2026-11-29 08:05 UTC');

    const outdated = describePdfVersionStatus(status({ matchesCurrentSource: false }));
    expect(outdated).toMatchObject({ tone: 'warn', action: 'recompile' });

    expect(describePdfVersionStatus(status())).toEqual({ tone: 'none', message: '' });
  });

  it('says when a Proposed PDF is the same as the Original, and where earlier changes are (KF-D84)', () => {
    // Every suggestion was accepted or rejected before it was built.
    const same = describePdfVersionStatus(status({ suggestions: 0 }));
    expect(same).toMatchObject({ tone: 'info', action: 'history' });
    expect(same.message).toContain('no suggestions in it');
    expect(same.message).toContain('the same as the Original');
    // v1: with a suggestion in it, nothing is said.
    expect(describePdfVersionStatus(status({ suggestions: 1 })).tone).toBe('none');
    // v2: out of date, gone or archived says more.
    expect(
      describePdfVersionStatus(status({ suggestions: 0, matchesCurrentSource: false })).action,
    ).toBe('recompile');
    expect(
      describePdfVersionStatus(status({ suggestions: 0, artifactAvailability: 'missing' })).tone,
    ).toBe('error');
    expect(
      describePdfVersionStatus(status({ suggestions: 0, isLatestForStream: false })).action,
    ).toBe('openLatest');
  });
});

describe('daily text versions in History (text versions A1)', () => {
  it('lists daily versions newest first, by local day, with Today and Yesterday', () => {
    const rows = textVersionRows(
      [
        { date: '2026-11-28', snapshotId: 'SRC-a' },
        { date: '2026-11-30', snapshotId: 'SRC-c' },
        { date: '2026-11-29', snapshotId: 'SRC-b' },
      ],
      new Date(2026, 10, 30, 23, 30),
    );
    expect(rows.map((row) => [row.snapshotId, row.label])).toEqual([
      ['SRC-c', 'Today'],
      ['SRC-b', 'Yesterday'],
      ['SRC-a', '2026-11-28'],
    ]);
  });

  it('marks a rebuilt version in the list and in the banner, which offers the latest PDF', () => {
    const [group] = groupPdfBuildHistory(
      [build({ buildId: 'BLD-0006', rebuiltFrom: '2026-11-20' })],
      '2026-11-30T13:00:00.000Z',
    );
    expect(group!.rows[0]).toMatchObject({
      badges: ['Archived', 'Rebuilt'],
      protectionTitle: 'Rebuilt from the text version of 2026-11-20',
    });
    expect(
      describePdfVersionStatus(status({ isLatestForStream: false, rebuiltFrom: '2026-11-20' })),
    ).toEqual({
      tone: 'info',
      message:
        'Viewing the text version of 2026-11-20, rebuilt 2026-11-29 08:05 UTC. The latest PDF is unchanged.',
      action: 'openLatest',
    });
  });
});

describe('checkpoints in History (text versions A2)', () => {
  const checkpoint = (overrides: Partial<PdfCheckpoint> & { checkpointId: string }) =>
    ({
      name: 'A checkpoint',
      kind: 'manual',
      createdAt: new Date(2026, 10, 30, 9, 0).toISOString(),
      snapshotId: `SRC-${'a'.repeat(64)}`,
      pdf: 'ready',
      buildId: 'BLD-0001',
      ...overrides,
    }) as PdfCheckpoint;

  it('lists checkpoints newest first with their day, an Automatic badge and what their PDF is', () => {
    const rows = checkpointRows(
      [
        checkpoint({ checkpointId: 'CKP-001', name: 'Sent out' }),
        checkpoint({
          checkpointId: 'CKP-003',
          name: 'Automatic: as left on 2026-11-20 (back after 10 days)',
          kind: 'automatic',
          createdAt: new Date(2026, 11, 1, 8, 0).toISOString(),
          pdf: 'pending',
          buildId: undefined,
        }),
        checkpoint({
          checkpointId: 'CKP-002',
          name: 'Broken',
          note: 'Before the big move',
          createdAt: new Date(2026, 10, 30, 18, 0).toISOString(),
          pdf: 'failed',
          buildId: undefined,
        }),
        checkpoint({
          checkpointId: 'CKP-000',
          name: 'main.tex as another program wrote it, 2026-11-29 09:15',
          createdAt: new Date(2026, 10, 29, 9, 15).toISOString(),
          pdf: 'none',
          buildId: undefined,
        }),
      ],
      new Date(2026, 11, 1, 12, 0),
    );
    expect(
      rows.map((row) => [row.checkpointId, row.dayLabel, row.badges, row.pdfLabel, row.openable]),
    ).toEqual([
      ['CKP-003', 'Today', ['Automatic'], 'Building its PDF…', false],
      ['CKP-002', 'Yesterday', [], 'Its PDF could not be built', false],
      ['CKP-001', 'Yesterday', [], '', true],
      ['CKP-000', '2026-11-29', [], 'Text only', false],
    ]);
    expect(rows[1]!.title).toBe('Broken\nBefore the big move');
  });

  it("marks a build that is a checkpoint's PDF", () => {
    const [group] = groupPdfBuildHistory(
      [build({ buildId: 'BLD-0005', protectedBy: ['checkpoint', 'recent_retention'] })],
      '2026-11-30T23:00:00.000Z',
    );
    expect(group!.rows[0]).toMatchObject({ badges: ['Archived', 'Checkpoint'], checkpoint: true });
  });
});

describe('Redline against an earlier version in History (B)', () => {
  it('offers Redline against this version on Original and Proposed builds, and names a Redline against one', () => {
    const [group] = groupPdfBuildHistory(
      [
        build({ buildId: 'BLD-0010', buildType: 'redline', against: 'submitted-v1' }),
        build({ buildId: 'BLD-0009', buildType: 'redline', isLatest: true }),
        build({ buildId: 'BLD-0008' }),
        build({ buildId: 'BLD-0007', buildType: 'proposed' }),
        build({ buildId: 'BLD-0006', availability: 'removed' }),
      ],
      '2026-11-30T13:00:00.000Z',
    );
    const rows = new Map(group!.rows.map((row) => [row.buildId, row]));
    expect(rows.get('BLD-0010')).toMatchObject({
      badges: ['Archived', 'vs submitted-v1'],
      protectionTitle: 'Redline of the text against submitted-v1',
    });
    expect([...rows.values()].map((row) => row.redlineAgainst)).toEqual([
      undefined,
      undefined,
      'BLD-0008',
      'BLD-0007',
      undefined,
    ]);

    // On screen: what it compared with, and whether the text has changed since.
    expect(
      describePdfVersionStatus(
        status({ isLatestForStream: false, against: 'submitted-v1', matchesCurrentSource: false }),
      ),
    ).toEqual({
      tone: 'info',
      message:
        'Redline of the text against submitted-v1, built 2026-11-29 08:05 UTC. The text has changed since.',
      action: 'openLatest',
    });
    expect(describePdfVersionStatus(status({ against: 'git-v1' }))).toEqual({
      tone: 'info',
      message: 'Redline of the text against git-v1, built 2026-11-29 08:05 UTC.',
    });
  });

  it('offers Redline against this version on every checkpoint, by its ID', () => {
    const rows = checkpointRows(
      [
        {
          checkpointId: 'CKP-002',
          name: 'Sent to the journal',
          kind: 'manual',
          createdAt: new Date(2026, 10, 30, 9, 0).toISOString(),
          snapshotId: `SRC-${'b'.repeat(64)}`,
          pdf: 'pending',
        },
        {
          checkpointId: 'CKP-001',
          name: 'First draft',
          kind: 'manual',
          createdAt: new Date(2026, 10, 29, 9, 0).toISOString(),
          snapshotId: `SRC-${'a'.repeat(64)}`,
          buildId: 'BLD-0001',
          pdf: 'ready',
        },
      ],
      new Date(2026, 11, 1, 12, 0),
    );
    expect(rows.map((row) => row.redlineAgainst)).toEqual(['CKP-002', 'CKP-001']);
  });
});

describe('Make Original… on a Proposed PDF', () => {
  const proposed = (overrides: Partial<PdfVersionStatus> = {}) => ({
    enabled: true,
    mode: 'proposed' as const,
    displayedBuildId: 'BLD-004',
    status: status({ buildId: 'BLD-004', suggestions: 2, ...overrides }),
  });

  it('is offered on the Proposed PDF on screen, naming how many suggestions it accepts', () => {
    const make = describeMakeOriginal(proposed());
    expect(make).toMatchObject({ shown: true, enabled: true, buildId: 'BLD-004' });
    expect(make.title).toContain('the 2 suggestions');
    expect(make.title).toContain('.tex files change');
  });

  it('is not shown on an Original or Redline PDF, an earlier version, or a PDF without a status', () => {
    expect(describeMakeOriginal({ ...proposed(), mode: 'canonical' }).shown).toBe(false);
    expect(describeMakeOriginal({ ...proposed(), mode: 'redline' }).shown).toBe(false);
    expect(describeMakeOriginal(proposed({ rebuiltFrom: '2026-12-01' })).shown).toBe(false);
    expect(describeMakeOriginal(proposed({ against: 'CKP-001' })).shown).toBe(false);
    // A PDF PalimTeX knows nothing about (reader mode, a project not set up): no status.
    expect(describeMakeOriginal({ ...proposed(), status: undefined, enabled: false }).shown).toBe(
      false,
    );
    expect(describeMakeOriginal(null).shown).toBe(false);
    // The status of a build no longer on screen.
    expect(describeMakeOriginal({ ...proposed(), displayedBuildId: 'BLD-005' }).shown).toBe(false);
  });

  it('is offered without History too: a PDF opened from the Explorer and switched to Proposed', () => {
    // The user's report: Proposed selected, no History button, and no Make Original… either.
    const make = describeMakeOriginal({ ...proposed(), enabled: false });
    expect(make).toMatchObject({ shown: true, enabled: true, buildId: 'BLD-004' });
    expect(
      describeMakeOriginal({ ...proposed({ matchesCurrentSource: false }), enabled: false }),
    ).toMatchObject({ shown: true, enabled: false });
  });

  it('is shown but cannot be clicked when the PDF is out of date, has no suggestion, or is gone', () => {
    const outdated = describeMakeOriginal(proposed({ matchesCurrentSource: false }));
    expect(outdated).toMatchObject({ shown: true, enabled: false });
    expect(outdated.title).toContain('recompile it first');
    const empty = describeMakeOriginal(proposed({ suggestions: 0 }));
    expect(empty).toMatchObject({ shown: true, enabled: false });
    expect(empty.title).toContain('no suggestion');
    const gone = describeMakeOriginal(proposed({ artifactAvailability: 'missing' }));
    expect(gone).toMatchObject({ shown: true, enabled: false });
    expect(gone.title).toContain('gone');
  });
});
