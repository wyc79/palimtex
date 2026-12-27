/**
 * The agent runs a command once the person has said yes to it (KF D81). Real commands in the
 * person's shell, on copies of an invented paper; nothing here reaches the network.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MACHINE_DIR_ENV,
  acceptRevisions,
  buildDiffSourceOps,
  createComment,
  ensureProjectIdentity,
  makeOp,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  renderPdfAsync,
  requestAgent,
  setProjectRoots,
  updateReviewSettings,
} from '@palimtex/core';
import { withoutComputer } from '../../core/src/events/names.js';
import { named, nth, short } from '../../core/test/support/numbers.js';
import {
  fauxAssistantMessage,
  fauxToolCall,
  scriptedPi,
  type ScriptedPi,
} from './support/scripted-pi.js';
import { similarRun } from '../src/agent/allowed-runs.js';
import { CommandOutput } from '../src/agent/command-output.js';
import { isSamePicture, readByPaper } from '../src/agent/kept-files.js';
import { BASE_INSTRUCTIONS } from '../src/agent/prompt.js';
import { AGENT_NAME } from '../src/agent/tool-parts.js';
import type { AgentService } from '../src/agent/service.js';
import { RUN_EVERYTHING, type AgentItem, type AgentSessionState } from '../src/shared/agent.js';
import { copyPaper, settled, testService, testTools } from './support/test-agent.js';

type Ask = AgentItem & { kind: 'ask' };

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-commands-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const ana = { kind: 'human', name: 'Ana' } as const;
let count = 0;
let paper: string;
let pi: ScriptedPi;
let service: AgentService;
const services: AgentService[] = [];
let tellSaved: (absFile: string) => void;
let states: (AgentSessionState | undefined)[] = [];

const inPaper = (file: string) => path.join(paper, file);
const read = (file: string) => fs.readFileSync(inPaper(file));
const suggestion = (id: string) => readCurrentState(paper).revisions.get(nth(paper, id));

/** A script that draws a figure: here it copies whichever picture its settings name. */
function addFigureScript(): void {
  fs.mkdirSync(inPaper('analysis'));
  fs.writeFileSync(
    inPaper('analysis/plot.sh'),
    'cp ../figures/$(cat style.txt) ../figures/results.png\n',
  );
  fs.writeFileSync(inPaper('analysis/style.txt'), 'results.png\n');
  // The fixture's two pictures are the same; a reader of PNGs stops before this.
  fs.appendFileSync(inPaper('figures/architecture.png'), 'another picture');
}

function newService(): AgentService {
  const made = testService(
    { folder: paper, dataDir: path.join(temp, `data-${count}`), loadEngine: () => pi.engine() },
    {
      createTools: (root) =>
        testTools(root, {
          commands: {
            env: process.env,
            personName: () => 'Ana',
            onSaved: (listener) => {
              tellSaved = listener;
              return () => (tellSaved = () => undefined);
            },
          },
        }),
      tellState: ({ conversation }) => states.push(conversation.state),
    },
  );
  services.push(made);
  return made;
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' });
const run = (command: string, more: object = {}) =>
  call('run_command', { command, why: 'Redraws the figure.', ...more });

/** With each thing named as the n-th of its kind (`REV-001`), as the script names it. */
const asks = async () => {
  const items = JSON.parse(
    short(paper, JSON.stringify((await service.state()).items)),
  ) as AgentItem[];
  return items.filter((item): item is Ask => item.kind === 'ask');
};

/** The question once it is in this state. */
async function question(state: Ask['state'], which = -1): Promise<Ask> {
  for (;;) {
    const found = (await asks()).at(which);
    if (found?.state === state) return found;
    if (!(await service.state()).running) {
      throw new Error(`The round ended; the question is ${JSON.stringify(found)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** One round in which the model wants one run and the person says yes. */
async function runOnce(command: string, more: object = {}): Promise<Ask> {
  pi.say(run(command, more), fauxAssistantMessage('Done.'));
  service.send('Redraw it, please.');
  service.answer((await question('asking')).id, true);
  await settled(service);
  return (await asks()).at(-1)!;
}

/** What the tool answered the model in its last request. */
const answered = () => short(paper, pi.requests.at(-1)!);

beforeEach(() => {
  paper = copyPaper(path.join(temp, `paper-${++count}`), { reviewed: true });
  addFigureScript();
  pi = scriptedPi({
    dataDir: path.join(temp, `data-${count}`),
    named: (text) => named(paper, text),
  });
  states = [];
  service = newService();
});
afterEach(() => {
  for (const made of services.splice(0)) made.dispose();
});

describe('KF-D81: "drive the code directly": the agent runs a script the person said yes to', () => {
  it('shows the exact command and waits; nothing has run before the yes', async () => {
    pi.say(run('touch ran.txt', { folder: 'analysis' }), fauxAssistantMessage('Done.'));
    service.send('Redraw it, please.');
    const asked = await question('asking');
    expect(asked).toMatchObject({
      what: 'run',
      subject: 'touch ran.txt',
      where: 'analysis',
      why: 'Redraws the figure.',
      parts: [],
    });
    expect(fs.existsSync(inPaper('analysis/ran.txt'))).toBe(false);
    expect((await service.state()).conversation.state).toBe('asking');

    service.answer(asked.id, true);
    await settled(service);
    expect(fs.existsSync(inPaper('analysis/ran.txt'))).toBe(true);
    expect((await asks())[0]).toMatchObject({ state: 'done' });
    expect(answered()).toContain('New files: analysis/ran.txt');
  });

  it('a no runs nothing and is told to the model', async () => {
    pi.say(run('touch ran.txt'), fauxAssistantMessage('Then not.'));
    service.send('Redraw it, please.');
    service.answer((await question('asking')).id, false);
    expect((await settled(service)).at(-1)).toMatchObject({ text: 'Then not.' });
    expect((await asks())[0]!.state).toBe('no');
    expect(fs.existsSync(inPaper('ran.txt'))).toBe(false);
    expect(answered()).toContain('did not want this run');
  });

  it('going on writing instead of answering is a no, and the message goes out next', async () => {
    pi.say(run('touch ran.txt'), fauxAssistantMessage('Then not.'), fauxAssistantMessage('Fine.'));
    service.send('Redraw it, please.');
    await question('asking');
    service.send('Use the other script.');
    await settled(service);
    expect((await asks())[0]!.state).toBe('no');
    expect(fs.existsSync(inPaper('ran.txt'))).toBe(false);
    expect(answered()).toContain('Use the other script.');
  });

  it('one yes accepts the change to the script and runs it; the figure waits in Review', async () => {
    const figure = read('figures/results.png');
    const comment = createComment(paper, ana, {
      body: 'Larger labels, please.',
      anchor: { relPath: 'sections/results.tex', from: 0, to: 12 },
    });
    const request = requestAgent(paper, ana, { items: [{ commentId: comment.commentId }] });
    pi.say(
      call('suggest_edits', {
        summary: 'Larger labels',
        edits: [
          {
            file: 'analysis/style.txt',
            original: 'results.png',
            replacement: 'architecture.png',
            reason: 'Larger labels.',
            comment_ids: [comment.commentId],
          },
        ],
      }),
      run('sh plot.sh', {
        folder: 'analysis',
        with_suggestions: ['REV-001'],
        comment_ids: [comment.commentId],
      }),
      call('look_at_picture', { file: 'figures/results.png', suggestion: 'REV-002' }),
      call('finish_request', { request_id: request.requestId, summary: 'Larger labels.' }),
      fauxAssistantMessage('REV-002 is ready.'),
    );
    service.sendRequest({ id: request.requestId, items: 1 });

    const asked = await question('asking');
    expect(asked.parts).toEqual([
      expect.objectContaining({ title: 'style.txt', detail: 'REV-001', diff: true }),
    ]);
    expect(asked.parts[0]!.text).toContain('-results.png\n+architecture.png');
    expect(suggestion('REV-001')!.status).toBe('pending');

    service.answer(asked.id, true);
    const items = await settled(service);
    expect(read('analysis/style.txt').toString()).toBe('architecture.png\n');
    expect(suggestion('REV-001')!.status).toBe('accepted');
    expect((await asks())[0]).toMatchObject({
      state: 'done',
      result: expect.stringMatching(/^Done in .+\. In Review: results\.png, REV-002\.$/) as string,
    });

    // The figure itself is the person's to decide on, like everything else of the paper.
    expect(read('figures/results.png').equals(figure)).toBe(true);
    expect(suggestion('REV-002')).toMatchObject({
      status: 'pending',
      commentIds: [comment.commentId],
      assetOps: [{ kind: 'replace_asset', targetRelPath: 'figures/results.png' }],
    });
    const looked = items.find((item) => item.kind === 'step' && item.tool === 'look_at_picture');
    expect(looked).toMatchObject({
      text: `Looked at results.png as ${nth(paper, 'REV-002')} would make it`,
    });
    const seen = pi.requests.at(-2)!;
    expect(seen).toContain(read('figures/architecture.png').toString('base64'));
    expect(seen).not.toContain(figure.toString('base64'));

    acceptRevisions(paper, ana, [nth(paper, 'REV-002')]);
    expect(read('figures/results.png').equals(read('figures/architecture.png'))).toBe(true);
  });

  it('what a command writes into the paper’s text is suggested, line by line', async () => {
    const before = read('sections/results.tex');
    const bib = read('references.bib');
    await runOnce(
      "printf 'A new last line.\\n' >> sections/results.tex && rm references.bib && printf 'x\\n' > table.tex",
    );
    expect(read('sections/results.tex').equals(before)).toBe(true);
    expect(read('references.bib').equals(bib)).toBe(true);
    const made = suggestion('REV-001')!;
    expect(made.sourceOps).toEqual([
      expect.objectContaining({
        relPath: 'sections/results.tex',
        kind: 'insert',
        replacement: 'A new last line.\n',
      }),
    ]);
    expect(suggestion('REV-002')).toBeUndefined();
    expect(answered()).toContain('It deleted references.bib; put back.');
    // A new file is in nobody's way.
    expect(read('table.tex').toString()).toBe('x\n');
  });

  it('a second run takes the place of the first one’s picture', async () => {
    await runOnce('cp figures/architecture.png figures/results.png');
    await runOnce("printf 'a third picture' > figures/results.png");
    expect(suggestion('REV-001')!.status).toBe('superseded');
    expect(suggestion('REV-002')!.status).toBe('pending');
    expect(answered()).toContain('figures/results.png (REV-002, instead of REV-001)');
  });

  it('KF-D158 v17: the same picture made once the person drew theirs anew takes the first one’s place', async () => {
    await runOnce('cp figures/architecture.png figures/results.png');
    await runOnce('cp figures/architecture.png figures/results.png');
    expect(suggestion('REV-002')).toBeUndefined();
    fs.writeFileSync(inPaper('figures/results.png'), 'drawn again by the person');
    await runOnce('cp figures/architecture.png figures/results.png');
    expect(suggestion('REV-001')!.status).toBe('superseded');
    acceptRevisions(paper, { kind: 'human', name: 'ana' }, [nth(paper, 'REV-002')]);
    expect(read('figures/results.png').equals(read('figures/architecture.png'))).toBe(true);
  });

  it('a new picture is in Review beside the one its agent on another computer suggested', async () => {
    await runOnce('cp figures/architecture.png figures/results.png');
    const status = () => ['REV-001', 'REV-002', 'REV-003'].map((id) => suggestion(id)?.status);
    const here = process.env[MACHINE_DIR_ENV];
    process.env[MACHINE_DIR_ENV] = path.join(temp, 'another computer');
    try {
      const drawn = await runOnce("printf 'a third picture' > figures/results.png");
      expect(drawn).toMatchObject({ state: 'done', result: expect.stringContaining('In Review') });
      expect(status()).toEqual(['pending', 'pending', undefined]);
      expect(answered()).toContain('figures/results.png (REV-002)');
      // Of its own on this computer it takes the place.
      await runOnce("printf 'a fourth picture' > figures/results.png");
      expect(status()).toEqual(['pending', 'superseded', 'pending']);
      // The very picture that waits already is not suggested a second time, whoever made it.
      await runOnce('cp figures/architecture.png figures/results.png');
      expect(readCurrentState(paper).revisions.size).toBe(3);
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });

  it('leaves the same picture alone, whatever time is written in it', () => {
    const files = ['one.pdf', 'two.pdf', 'three.pdf', 'one.png', 'two.png'].map((name) =>
      path.join(temp, name),
    ) as [string, string, string, string, string];
    const pdf = (time: string, what: string) =>
      `%PDF-1.4\n<< /Creator (Plots) /CreationDate (D:${time}) >>\n${what}\n`;
    fs.writeFileSync(files[0], pdf('20260102', 'line'));
    fs.writeFileSync(files[1], pdf('20260304', 'line'));
    fs.writeFileSync(files[2], pdf('20260102', 'curve'));
    fs.writeFileSync(files[3], '1');
    fs.writeFileSync(files[4], '2');
    expect(isSamePicture(files[0], files[1])).toBe(true);
    expect(isSamePicture(files[0], files[2])).toBe(false);
    expect(isSamePicture(files[3], files[4])).toBe(false);
  });

  it('a run that failed changes nothing in the paper, and says what went wrong', async () => {
    const figure = read('figures/results.png');
    const asked = await runOnce(
      "printf 'half' > figures/results.png; echo 'No module named plots' >&2; exit 3",
    );
    expect(asked).toMatchObject({
      state: 'failed',
      output: 'No module named plots',
      result: expect.stringMatching(
        /^Ended with an error after .+ \(exit code 3\)\. What it did to results\.png was taken back\.$/,
      ) as string,
    });
    expect(read('figures/results.png').equals(figure)).toBe(true);
    expect(readCurrentState(paper).revisions.size).toBe(0);
    expect(answered()).toContain('No module named plots');
  });

  it('Stop ends it with everything it started, and puts the paper’s files back', async () => {
    const figure = read('figures/results.png');
    pi.say(
      run("printf 'half' > figures/results.png; (sleep 600 & echo $! > inner.txt; wait)"),
      fauxAssistantMessage('Stopped, then.'),
    );
    service.send('Redraw it, please.');
    const { id } = await question('asking');
    service.answer(id, true);
    await question('running');
    while (!fs.existsSync(inPaper('inner.txt')) || !read('inner.txt').length)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const inner = read('inner.txt').toString().trim();
    service.answer(id, false);
    await settled(service);
    expect((await asks())[0]).toMatchObject({ state: 'stopped' });
    expect(read('figures/results.png').equals(figure)).toBe(true);
    expect(() => execFileSync('ps', ['-p', inner])).toThrow();
    // The agent goes on and hears of it.
    expect(answered()).toContain('The person stopped it');
  });

  it('a window that closes ends the command and puts the files back at once', async () => {
    const figure = read('figures/results.png');
    pi.say(run("printf 'half' > figures/results.png; echo started; sleep 600"));
    service.send('Redraw it, please.');
    service.answer((await question('asking')).id, true);
    while (!(await asks())[0]!.output) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(read('figures/results.png').toString()).toBe('half');
    service.dispose(); // and nothing more runs in this process after it
    expect(read('figures/results.png').equals(figure)).toBe(true);
    service = newService();
    expect((await asks())[0]).toMatchObject({
      state: 'stopped',
      result: 'PalimTeX was closed.',
    });
  });

  it('leaves alone what the person saved or accepted meanwhile', async () => {
    pi.say(
      run('echo started; while [ ! -e go ]; do sleep 0.05; done'),
      fauxAssistantMessage('Done.'),
    );
    service.send('Redraw it, please.');
    service.answer((await question('asking')).id, true);
    while (!(await asks())[0]!.output) await new Promise((resolve) => setTimeout(resolve, 10));
    fs.writeFileSync(inPaper('main.tex'), 'Their own words.\n');
    tellSaved(inPaper('main.tex'));
    fs.writeFileSync(inPaper('go'), '');
    await settled(service);
    expect(read('main.tex').toString()).toBe('Their own words.\n');
    expect(readCurrentState(paper).revisions.size).toBe(0);
  });

  it('goes on in its own session while the person is in another, which says it waits for them', async () => {
    pi.say(run('touch ran.txt'), fauxAssistantMessage('Done.'));
    service.send('Redraw it, please.');
    const { id } = await question('asking');
    service.newConversation();
    const [other] = (await service.state()).others;
    expect(other).toMatchObject({ state: 'asking' });
    service.openConversation(other!.id);
    service.answer(id, true);
    await settled(service);
    expect(fs.existsSync(inPaper('ran.txt'))).toBe(true);
  });

  it('asks nothing it may not run, and says why to the model', async () => {
    const suggest = (file: string, original: string) =>
      call('suggest_edits', {
        summary: 'Edit',
        edits: [{ file, original, replacement: 'Other', reason: 'Because.' }],
      });
    pi.say(
      suggest('sections/results.tex', 'Results'),
      suggest('analysis/style.txt', 'results.png'),
      run('sh plot.sh', { with_suggestions: ['REV-001'] }),
      run('sh plot.sh', { with_suggestions: ['REV-009'] }),
      run('sh plot.sh', { folder: '../' }),
      run('sh plot.sh', { folder: 'nowhere' }),
      run('palimtex revisions accept REV-001 --human-confirm'),
      run('echo safe \u202e; rm -rf x'),
      run(`echo ${'x'.repeat(5000)}`),
      fauxAssistantMessage('None of it ran.'),
    );
    service.send('Try it.');
    const items = await settled(service);
    expect(await asks()).toEqual([]);
    expect(
      items.flatMap((item) =>
        item.kind === 'step' && item.tool === 'run_command' ? [item.detail] : [],
      ),
    ).toEqual([
      expect.stringContaining('which the person decides on in Review'),
      // A suggestion nobody made is the model's mistake (KF D113).
      'It named REV-009, which does not exist, and was asked to correct that.',
      '../ is not a folder of the project.',
      'There is no folder nowhere.',
      expect.stringContaining('use your other tools'),
      'The command has characters in it that cannot be seen.',
      expect.stringContaining('too long for the person to check'),
    ]);
    expect(suggestion('REV-001')!.status).toBe('pending');
  });

  it('does not run on a change that is no longer the one the person saw', async () => {
    pi.say(
      call('suggest_edits', {
        summary: 'Style',
        edits: [
          {
            file: 'analysis/style.txt',
            original: 'results.png',
            replacement: 'architecture.png',
            reason: 'Larger labels.',
          },
        ],
      }),
      run('touch ran.txt', { with_suggestions: ['REV-001'] }),
      fauxAssistantMessage('Not run.'),
    );
    service.send('Redraw it, please.');
    const asked = await question('asking');
    rejectRevision(paper, ana, nth(paper, 'REV-001'));
    service.answer(asked.id, true);
    await settled(service);
    expect((await asks())[0]).toMatchObject({
      state: 'failed',
      result: 'Not run: REV-001 was rejected meanwhile.',
    });
    expect(fs.existsSync(inPaper('ran.txt'))).toBe(false);
  });

  it('two runs wanted at once are asked one after the other', async () => {
    pi.say(
      fauxAssistantMessage(
        [
          fauxToolCall('run_command', { command: 'touch one.txt', why: 'One.' }),
          fauxToolCall('run_command', { command: 'touch two.txt', why: 'Two.' }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('Done.'),
    );
    service.send('Both, please.');
    const first = await question('asking');
    expect(await asks()).toHaveLength(1);
    service.answer(first.id, false);
    const second = await question('asking');
    expect(second.subject).toBe('touch two.txt');
    service.answer(second.id, true);
    await settled(service);
    expect([fs.existsSync(inPaper('one.txt')), fs.existsSync(inPaper('two.txt'))]).toEqual([
      false,
      true,
    ]);
  });

  it('this computer’s paths stay out of what the model reads', async () => {
    const asked = await runOnce('pwd; echo $HOME; env | grep ELECTRON_RUN_AS_NODE; true');
    expect(asked.output).toBe('.\n~');
    for (const sent of pi.requests) {
      expect(sent).not.toContain(temp);
      expect(sent).not.toContain(os.homedir());
    }
  });

  it('a sub-agent cannot ask for a run', async () => {
    pi.say(
      call('delegate', { jobs: [{ title: 'Look', job: 'Look.' }] }),
      fauxAssistantMessage('Looked.'),
      fauxAssistantMessage('Done.'),
    );
    service.send('Have it looked at.');
    await settled(service);
    expect(pi.requests[0]).toContain('"run_command"');
    expect(pi.requests[1]).not.toContain('"run_command"');
  });

  it('names the project’s own Python environment', async () => {
    fs.mkdirSync(inPaper('analysis/.venv'));
    fs.writeFileSync(inPaper('analysis/.venv/pyvenv.cfg'), 'home = /usr/bin\n');
    fs.writeFileSync(inPaper('analysis/plot.py'), 'print(1)\n');
    pi.say(call('paper_overview', {}), fauxAssistantMessage('Seen.'));
    service.send('What is there?');
    await settled(service);
    expect(answered()).toContain('analysis/.venv');
  });
});

describe('T28: a command and the letters of the paper’s files', () => {
  const RESULTS = 'sections/results.tex';
  const MARK = Buffer.from([0xef, 0xbb, 0xbf]);
  const words = 'Le café déjà fermé.\n';
  const save = (file: string, now: Buffer | string) => fs.writeFileSync(inPaper(file), now);
  /** A command that puts a prepared file in the place of the paper's: a script saving its work. */
  const saves = (file: string, now: Buffer) => {
    save('analysis/made', now);
    return `cp analysis/made ${file}`;
  };

  it('a change to a file that begins with a byte-order mark is suggested, and accepting keeps the mark', async () => {
    const before = Buffer.concat([MARK, Buffer.from(words)]);
    save(RESULTS, before);
    const now = Buffer.concat([MARK, Buffer.from(words.replace('fermé', 'ouvert'))]);
    expect((await runOnce(saves(RESULTS, now))).result).toContain(
      'In Review: results.tex, REV-001',
    );
    expect(suggestion('REV-001')!.sourceOps[0]).toMatchObject({ from: 0, expectedOriginal: words });
    acceptRevisions(paper, ana, [nth(paper, 'REV-001')]);
    expect(read(RESULTS)).toEqual(now);
  });

  it('a command that only drops the mark changes nothing', async () => {
    const before = Buffer.concat([MARK, Buffer.from(words)]);
    save(RESULTS, before);
    await runOnce(saves(RESULTS, Buffer.from(words)));
    expect(readCurrentState(paper).revisions.size).toBe(0);
    expect(read(RESULTS)).toEqual(before);
  });

  it('a command that saves the paper’s file in another encoding is put back, with why; its picture still waits', async () => {
    save(RESULTS, words);
    const other = Buffer.from(words.replace('fermé', 'ouvert, hélas'), 'latin1');
    const asked = await runOnce(
      `${saves(RESULTS, other)} && cp figures/architecture.png figures/results.png`,
    );
    expect(asked.state).toBe('done');
    expect(asked.result).toMatch(
      /In Review: results\.png, REV-001\. What it did to results\.tex was taken back\. .*something other than UTF-8/,
    );
    expect(answered()).toMatch(
      /results\.tex was put back and is not suggested\. .*has to write UTF-8/,
    );
    expect(readCurrentState(paper).revisions.size).toBe(1);
    expect(read(RESULTS).toString()).toBe(words);
  });

  it('a file of the paper that is not UTF-8 is put back, whatever the command made of it', async () => {
    const before = Buffer.from(words, 'latin1');
    save(RESULTS, before);
    const asked = await runOnce(saves(RESULTS, Buffer.from(before.toString('utf8'))));
    expect(asked.result).toMatch(/results\.tex was taken back\. .*is not saved as UTF-8/);
    expect(answered()).toMatch(/is not saved as UTF-8, so PalimTeX can show it/);
    expect(readCurrentState(paper).revisions.size).toBe(0);
    expect(read(RESULTS)).toEqual(before);
  });

  /** What a program saves that takes a file for UTF-8 when it is not. */
  const misread = (now: Buffer) => Buffer.from(now.toString('utf8'));
  const inReview = (file: string) =>
    [...readCurrentState(paper).revisions.values()].filter(
      ({ status, sourceOps, assetOps }) =>
        status === 'pending' &&
        (sourceOps.some((op) => op.relPath === file) ||
          assetOps.some((op) => op.targetRelPath === file)),
    );

  it('a word with a letter that was lost is put back, with why; the other file’s change still waits', async () => {
    save(RESULTS, words);
    const lost = Buffer.from(words.replace('café', 'caf\uFFFD'));
    const asked = await runOnce(
      `${saves(RESULTS, lost)} && printf 'One more.\\n' >> sections/methods.tex`,
    );
    expect(asked.state).toBe('done');
    expect(asked.result).toMatch(
      /In Review: methods\.tex, REV-001\. What it did to results\.tex was taken back\. .*“caf\uFFFD”/,
    );
    expect(read(RESULTS).toString()).toBe(words);
    expect(inReview(RESULTS)).toEqual([]);
  });

  it('a picture saved as text is put back, with why; another picture still waits', async () => {
    const before = read('figures/results.png');
    const asked = await runOnce(
      `${saves('figures/results.png', misread(before))} && printf 'a third one' > figures/architecture.png`,
    );
    expect(asked.state).toBe('done');
    expect(asked.result).toMatch(
      /In Review: architecture\.png, REV-001\. What it did to results\.png was taken back\. .*parts replaced by “\uFFFD”/,
    );
    expect(read('figures/results.png')).toEqual(before);
    expect(inReview('figures/results.png')).toEqual([]);
  });

  /** What the paper reads that is no LaTeX by its ending; it only names `analysis/other.csv`. */
  const readToo = {
    'figures/plot.tikz': '\\node at (0,0) {Le café fermé};\n',
    'plots/table.csv': 'lieu;état\ncafé;fermé\n',
    'plots/own.def': '\\def\\lieu{café fermé}\n',
  };
  function addFilesItReads(encoding: BufferEncoding = 'utf8'): void {
    fs.mkdirSync(inPaper('plots'));
    for (const [file, text] of Object.entries(readToo)) save(file, Buffer.from(text, encoding));
    const main = read('main.tex').toString();
    const lines =
      '\\input{plots/own.def}\n\\input{figures/plot.tikz}\n\\addplot table {plots/table.csv};\n\\texttt{analysis/other.csv}\n';
    save(
      'main.tex',
      main.replace('\\end{document}', () => `${lines}\\end{document}`),
    );
    save('analysis/other.csv', 'a;1\n');
  }
  const rewrites = (made: (file: string) => Buffer) =>
    Object.keys(readToo)
      .map((file, index) => {
        save(`analysis/made-${index}`, made(file));
        return `cp analysis/made-${index} ${file}`;
      })
      .join(' && ');

  it('a drawing, a table and definitions the paper reads are suggested like its other files', async () => {
    addFilesItReads();
    const now = (file: string) =>
      Buffer.from(readToo[file as keyof typeof readToo].replace('fermé', 'ouvert'));
    const asked = await runOnce(`${rewrites(now)} && printf 'a;2\\n' > analysis/other.csv`);
    expect(asked.result).toMatch(/In Review: .*\. It wrote other\.csv\./);
    expect(answered()).not.toContain('Nothing in the paper’s own files changed');
    expect(read('analysis/other.csv').toString()).toBe('a;2\n');
    for (const [file, text] of Object.entries(readToo)) {
      expect(asked.result).toContain(path.basename(file));
      expect(read(file).toString(), file).toBe(text);
      const [made] = inReview(file);
      expect(made!.sourceOps.map((op) => op.replacement).join(), file).toContain('ouvert');
      acceptRevisions(paper, ana, [made!.revisionId]);
      expect(read(file), file).toEqual(now(file));
    }
  });

  it('so is one that only a build of the paper shows it reads', async () => {
    fs.mkdirSync(inPaper('plots'));
    save('plots/own.def', '\\def\\lieu{closed}\n');
    const main = read('main.tex').toString();
    // A macro made of another is not followed; a bibliography of TeX Live's is not in the project.
    const lines =
      '\\newcommand{\\base}{plots}\n\\newcommand{\\from}{\\base/own}\n\\input{\\from.def}\n\\begin{document}\n\\bibliography{IEEEabrv}';
    save(
      'main.tex',
      main.replace('\\begin{document}', () => lines),
    );
    const build = await renderPdfAsync(paper);
    expect(build.ok, build.logTail).toBe(true);
    const asked = await runOnce("printf '\\\\def\\\\lieu{open}\\n' > plots/own.def");
    expect(asked.result).toContain('In Review: own.def, REV-001.');
    expect(read('plots/own.def').toString()).toBe('\\def\\lieu{closed}\n');
  }, 60_000);

  /** A second document that reads a Latin-1 table, after a first one with `lines` added. */
  function addSecondDocument(lines: string): void {
    fs.mkdirSync(inPaper('plots'));
    save('plots/table.csv', Buffer.from('lieu;état\ncafé;fermé\n', 'latin1'));
    save(
      'supplement.tex',
      '\\documentclass{article}\n\\begin{document}\n\\addplot table {plots/table.csv};\n\\end{document}\n',
    );
    const main = read('main.tex').toString();
    save(
      'main.tex',
      main.replace('\\end{document}', () => `${lines}\\end{document}`),
    );
    setProjectRoots(paper, [
      { path: 'main.tex', role: 'main' },
      { path: 'supplement.tex', role: 'supplement' },
    ]);
  }

  it('so is one of a later document, whatever an earlier one names that is not there or cannot be read', async () => {
    addSecondDocument('\\bibliography{IEEEabrv,references}\n\\input{plots/closed}\n');
    save('plots/closed.tex', 'Closed.\n');
    fs.chmodSync(inPaper('plots/closed.tex'), 0);
    const files = ['plots/table.csv', 'plots/closed.tex', 'references.bib'];
    expect([...readByPaper(paper, files)].sort()).toEqual([...files].sort());
    fs.rmSync(inPaper('plots/closed.tex'));
    const before = read('plots/table.csv');
    const asked = await runOnce(saves('plots/table.csv', misread(before)));
    expect(asked.result).toContain('What it did to table.csv was taken back.');
    expect(read('plots/table.csv')).toEqual(before);
  });

  it('nothing is run while a file of the paper cannot be read, and which one is said in words', async () => {
    addSecondDocument('\\usepackage{mine}\n');
    save('sections/closed.tex', 'Closed.\n');
    save('mine.sty', '% own\n');
    save('notes.md', 'A note.\n');
    for (const file of [
      'mine.sty',
      'notes.md',
      'plots/table.csv',
      'figures/results.png',
      'sections/closed.tex',
      'references.bib',
    ]) {
      const before = read(file);
      fs.chmodSync(inPaper(file), 0);
      const said = `${file} is a file of the paper and cannot be read, so what a command does to it could not be put back. Nothing was run. Make it readable, then run it again.`;
      const asked = await runOnce(`rm -f ${file} && printf 'a;1\\n' > ran.csv`);
      expect(asked.state, file).toBe('failed');
      expect(asked.result).toBe(said);
      expect(answered()).toContain(said);
      expect(fs.existsSync(inPaper('ran.csv'))).toBe(false);
      fs.chmodSync(inPaper(file), 0o644);
      expect(read(file), file).toEqual(before);
    }
  });

  it('what a command would take along is not accepted when it cannot be run', async () => {
    addSecondDocument('');
    fs.chmodSync(inPaper('plots/table.csv'), 0);
    const edits = [
      { file: 'analysis/style.txt', original: 'results', replacement: 'other', reason: 'x' },
    ];
    pi.say(
      call('suggest_edits', { summary: 'Style', edits }),
      run('true', { with_suggestions: ['REV-001'] }),
      fauxAssistantMessage('Done.'),
    );
    service.send('Go.');
    service.answer((await question('asking')).id, true);
    await settled(service);
    expect((await asks()).at(-1)!.result).toContain('Nothing was run.');
    expect(suggestion('REV-001')!.status).toBe('pending');
  });

  it('one in a folder a macro names is found, whichever way the macro is written', async () => {
    const names = (lines: string) => {
      save('main.tex', `\\documentclass{article}\n${lines}\n\\begin{document}\n\\end{document}\n`);
      return [...readByPaper(paper, ['plots/table.csv', 'plots/own.def', 'other/table.csv'])];
    };
    for (const macro of [
      '\\newcommand{\\data}{plots}',
      '\\newcommand*\\data{plots}',
      '\\renewcommand{\\data}{plots}',
      '\\providecommand{\\data}{ plots }',
      '\\def\\data{plots}',
      '\\gdef\\data{plots}',
      '\\edef\\data{plots}',
      '\\newcommand{\\data}[0]{plots}',
      '\\DeclareRobustCommand{\\data}{plots}',
      '\\newcommand{\\data}{%\n  plots% the folder\n}',
      '\\newcommand{\\data}{other}\n\\renewcommand{\\data}{plots}',
      `${[1, 2, 3, 4].map((n) => `% \\newcommand{\\data}{old${n}}\n`).join('')}\\newcommand{\\data}{plots}`,
    ]) {
      for (const use of ['\\data/table.csv', '{\\data}/table.csv', '\\data{}/table.csv']) {
        expect(names(`${macro}\n\\addplot table [x=a] {${use}};`), macro + use).toContain(
          'plots/table.csv',
        );
      }
    }
    expect(names('\\newcommand{\\own}{plots/table.csv}\n\\csvreader{\\own}{}{}')).toEqual([
      'plots/table.csv',
    ]);
    // Of its own arguments or of another macro: known only from a build.
    for (const macro of ['\\newcommand{\\data}[1]{plots}', '\\def\\a{plots}\\def\\data{\\a}']) {
      expect(names(`${macro}\n\\addplot table {\\data/table.csv};`), macro).toEqual([]);
    }
    expect(names('\\def\\data{plots}\n\\texttt{\\data/table.csv}')).toEqual([]);
  });

  it('a table in a folder a macro names is put back when it would lose letters', async () => {
    addSecondDocument('');
    const table = '\\newcommand{\\data}{plots}\n\\addplot table {\\data/table.csv};\n';
    save(
      'supplement.tex',
      read('supplement.tex')
        .toString()
        .replace(/\\addplot.*\n/, () => table),
    );
    const before = read('plots/table.csv');
    const asked = await runOnce(saves('plots/table.csv', misread(before)));
    expect(asked.result).toContain('What it did to table.csv was taken back.');
    expect(read('plots/table.csv')).toEqual(before);
  });

  it('a file nothing shows to be the paper’s is named, to the person and to the model', async () => {
    addSecondDocument('');
    const table = '\\newcommand{\\data}[1]{plots/#1}\n\\addplot table {\\data{table.csv}};\n';
    save(
      'supplement.tex',
      read('supplement.tex')
        .toString()
        .replace(/\\addplot.*\n/, () => table),
    );
    save('plots/new.csv', 'a;1\n');
    for (const [command, person, model] of [
      [
        "printf 'a;2\\n' > plots/new.csv",
        'It wrote new.csv.',
        'It wrote these files of the project: plots/new.csv.',
      ],
      ["printf 'a;2\\n' > plots/made.csv", 'New: made.csv.', 'New files: plots/made.csv.'],
      [
        'mv plots/new.csv plots/moved.csv',
        'New: moved.csv. It deleted new.csv.',
        'New files: plots/moved.csv.\\nIt deleted these files of the project: plots/new.csv.',
      ],
      [
        'rm plots/table.csv',
        'It deleted table.csv.',
        'It deleted these files of the project: plots/table.csv.',
      ],
    ] as const) {
      const asked = await runOnce(command);
      expect(asked.result).toBe(`Done in under a second. ${person}`);
      expect(answered()).toContain(model);
      expect(answered()).not.toContain('Nothing in the paper’s own files changed');
    }
  });

  it('the search for them takes no longer than reading the text, however odd it is', () => {
    const odd = {
      'values never closed': 'x [0,1 '.repeat(20_000),
      'one long line of spaces': `\\newcommand${' '.repeat(200_000)}\\input${' '.repeat(200_000)}x`,
      'braces never closed': '{\\data[ '.repeat(40_000),
      'one macro defined again and again': Array.from(
        { length: 20_000 },
        (_, n) => `\\def\\data{folder${n}}\n`,
      ).join(''),
    };
    for (const [what, text] of Object.entries(odd)) {
      save('main.tex', `\\documentclass{article}\n\\begin{document}\n${text}\n\\end{document}\n`);
      const started = performance.now();
      readByPaper(paper, ['plots/table.csv']);
      // 12,000 such values took 5 s, 100,000 spaces 16 s, 20,000 definitions 7 s.
      expect(performance.now() - started, what).toBeLessThan(2000);
    }
  });

  it('a table read as UTF-8 and saved as UTF-16 is put back, with why', async () => {
    addSecondDocument('');
    const before = read('plots/table.csv');
    for (const mark of ['\uFEFF', '']) {
      const lost = Buffer.from(mark + before.toString('utf8'), 'utf16le');
      const asked = await runOnce(saves('plots/table.csv', lost));
      expect(asked.result).toContain('What it did to table.csv was taken back.');
      expect(read('plots/table.csv')).toEqual(before);
    }
    expect(readCurrentState(paper).revisions.size).toBe(0);
  });

  it('a table of numbers made anew is suggested as one change, without a wait', async () => {
    addFilesItReads();
    const table = (seed: number) =>
      Array.from({ length: 9000 }, (_, i) => `${i};${(i * 7919 + seed * 104729) % 1000003}\n`);
    save('plots/table.csv', `x;y\n${table(1).join('')}`);
    const now = `x;y\n${table(2).join('')}`;
    const started = performance.now();
    await runOnce(saves('plots/table.csv', Buffer.from(now)));
    // The comparison alone took about 8 s.
    expect(performance.now() - started).toBeLessThan(4000);
    const [made] = inReview('plots/table.csv');
    expect(made!.sourceOps).toHaveLength(1);
    acceptRevisions(paper, ana, [made!.revisionId]);
    expect(read('plots/table.csv').toString()).toBe(now);
  });

  it('a long drawing whose words do not belong there does not take the picture with it', async () => {
    fs.mkdirSync(inPaper('plots'));
    const long = '% a plain line of the drawing\n'.repeat(8000);
    save('plots/long.tikz', long);
    const main = read('main.tex').toString();
    save(
      'main.tex',
      main
        .replace(/\\usepackage\[utf8\]\{inputenc\}\n?/, '')
        .replace(/(\\documentclass[^\n]*\n)/, '$1\\usepackage[latin1]{inputenc}\n')
        .replace('\\end{document}', () => '\\input{plots/long.tikz}\n\\end{document}'),
    );
    const accents = Buffer.from(`${long}\\node {café};\n`);
    const asked = await runOnce(
      `${saves('plots/long.tikz', accents)} && printf 'a third one' > figures/results.png`,
    );
    expect(asked.state).toBe('done');
    expect(asked.result).toMatch(
      /In Review: results\.png, REV-001\. What it did to long\.tikz was taken back\. “café” cannot go into/,
    );
    expect(read('plots/long.tikz').toString()).toBe(long);
  });

  it('a command that only adds a byte-order mark: the model is told so, and nothing is suggested', async () => {
    addFilesItReads();
    const [file, text] = ['plots/table.csv', readToo['plots/table.csv']];
    await runOnce(saves(file, Buffer.concat([MARK, Buffer.from(text)])));
    expect(answered()).toContain(
      'It changed only the byte-order mark (an invisible sign some programs begin a file with) of plots/table.csv; that was put back and is not suggested.',
    );
    expect(answered()).not.toMatch(/Made anew and the same|Nothing in the paper’s own files/);
    expect(read(file).toString()).toBe(text);
    expect(readCurrentState(paper).revisions.size).toBe(0);
  });

  it('a file of the paper it deleted is put back, and the person is told so too', async () => {
    const asked = await runOnce('rm references.bib');
    expect(asked.result).toBe(
      'Done in under a second. It deleted references.bib; that was put back.',
    );
    expect(answered()).toContain('It deleted references.bib; put back.');
    expect(fs.existsSync(inPaper('references.bib'))).toBe(true);
  });

  it('accepting a long table made anew keeps what was typed into it since, or is refused', async () => {
    const row = (i: number, seed: number) =>
      `${i};${(i * 7919 + seed * 104729) % 1000003};${'x'.repeat(8)}\n`;
    const table = (seed: (i: number) => number) =>
      Array.from({ length: 10_000 }, (_, i) => row(i, seed(i))).join('');
    addFilesItReads();
    const old = table(() => 1);
    expect(old.length).toBeGreaterThan(200_000);
    // A few rows made anew: the row typed since stays beside them.
    save('plots/table.csv', old);
    const few = table((i) => (i % 100 === 0 ? 2 : 1));
    await runOnce(saves('plots/table.csv', Buffer.from(few)));
    save('plots/table.csv', `${old}typed;by;hand\n`);
    acceptRevisions(paper, ana, [inReview('plots/table.csv')[0]!.revisionId]);
    expect(read('plots/table.csv').toString()).toBe(`${few}typed;by;hand\n`);
    // Every row made anew: with one of them changed since, it is refused.
    save('plots/table.csv', old);
    await runOnce(saves('plots/table.csv', Buffer.from(table(() => 2))));
    const typed = old.replace('\n5000;', '\ntyped;by;hand\n5000;');
    save('plots/table.csv', typed);
    const [made] = inReview('plots/table.csv');
    expect(() => acceptRevisions(paper, ana, [made!.revisionId])).toThrow(/conflicting.*Nothing/);
    expect(read('plots/table.csv').toString()).toBe(typed);
  });

  it('a section written anew is suggested line by line: accepting is quick, and what else waits there stays', async () => {
    const words =
      'lantern harbour granite willow copper meadow signal thicket orchard ribbon'.split(' ');
    const row = (i: number, anew: boolean) =>
      `Row ${i} ${words[(i * 3 + (anew ? 1 : 0)) % 10]} ${(i * (anew ? 104729 : 7919)) % 1000003}.`;
    /** Every second line of the first `upTo` is one the command writes anew. */
    const section = (rows: number, upTo: number, anew: boolean) =>
      Array.from({ length: rows }, (_, i) =>
        i % 2 && i < upTo ? row(i, anew) : `Line ${i} of the ${words[(i * 7) % 10]} stays here.`,
      ).join('\n');
    const file = 'sections/long.tex';
    const main = read('main.tex').toString();
    save(
      'main.tex',
      main.replace('\\end{document}', () => '\\input{sections/long}\n\\end{document}'),
    );
    for (const [rows, upTo] of [
      [2400, 1010],
      [2400, 2400],
      [6000, 6000],
    ] as const) {
      const before = section(rows, upTo, false);
      save(file, before);
      const at = (line: number) => before.indexOf(`Line ${line} of`);
      for (const line of [100, 200, 300, 500, 700]) {
        const anchor = { relPath: file, from: at(line), to: at(line) + 8 };
        createComment(paper, ana, { body: `About line ${line}`, anchor });
      }
      const wording = (line: number) => ({
        explanation: 'x',
        sourceOps: [makeOp(before, file, at(line), at(line) + 4, 'LINE', 'replace')],
      });
      const agent = { kind: 'agent', name: AGENT_NAME } as const;
      const ids = [
        ...proposeRevisions(paper, agent, { revisions: [150, 400, 650].map(wording) }).revisions,
        ...proposeRevisions(paper, ana, { revisions: [wording(250)] }).revisions,
      ].map((rev) => rev.revisionId);
      const waiting = () => ids.map((id) => suggestion(id)!.status);

      await runOnce(saves(file, Buffer.from(section(rows, upTo, true))));
      expect(waiting()).toEqual(ids.map(() => 'pending'));
      const made = [...readCurrentState(paper).revisions.values()].at(-1)!;
      const started = performance.now();
      acceptRevisions(paper, ana, [made.revisionId]);
      // It took 2.7 s, 16 s and 111 s; under a second now.
      expect(performance.now() - started, `${rows} lines`).toBeLessThan(2500);
      expect(read(file).toString()).toBe(section(rows, upTo, true));
      expect(waiting()).toEqual(ids.map(() => 'pending'));
      for (const id of ids) rejectRevision(paper, ana, id);
    }
  }, 60_000);

  it('a very long table keeps its mark when a command writes it anew without one', async () => {
    addFilesItReads();
    const long = 'café;1\n'.repeat(300_000);
    save('plots/table.csv', Buffer.concat([MARK, Buffer.from(long)]));
    await runOnce(saves('plots/table.csv', Buffer.from(`${long}fermé;2\n`)));
    acceptRevisions(paper, ana, [inReview('plots/table.csv')[0]!.revisionId]);
    expect(read('plots/table.csv')).toEqual(Buffer.concat([MARK, Buffer.from(`${long}fermé;2\n`)]));
  });

  it('one of them that would lose letters is put back, with why', async () => {
    addFilesItReads('latin1');
    save('plots/table.csv', Buffer.from(readToo['plots/table.csv'], 'utf16le'));
    const before = new Map(Object.keys(readToo).map((file) => [file, read(file)]));
    const asked = await runOnce(rewrites((file) => misread(before.get(file)!)));
    for (const [file, bytes] of before) {
      expect(asked.result).toContain(`What it did to ${path.basename(file)} was taken back.`);
      expect(read(file), file).toEqual(bytes);
    }
    expect(answered()).not.toContain('Nothing in the paper’s own files changed');
    expect(readCurrentState(paper).revisions.size).toBe(0);
  });

  it('a table over 2 MB is suggested as a file, and the model is told what accepting does', async () => {
    addFilesItReads();
    const long = 'café;1\n'.repeat(300_000);
    save('plots/table.csv', long);
    const asked = await runOnce(
      "printf 'fermé;2\\n' >> plots/table.csv && printf 'a third one' > figures/results.png",
    );
    expect(asked.result).toMatch(/In Review: .*table\.csv, REV-/);
    expect(answered()).toContain(
      'plots/table.csv goes as a whole file: accepting replaces all of it, and changes made to it since are not kept.',
    );
    expect(inReview('plots/table.csv')[0]!.assetOps).toHaveLength(1);
    expect(read('plots/table.csv').toString()).toBe(long);
  });

  it('a table the person accepted for the run stays as accepted, though the paper reads it', async () => {
    addFilesItReads();
    pi.say(
      call('suggest_edits', {
        summary: 'State',
        edits: [
          {
            file: 'plots/table.csv',
            original: 'fermé',
            replacement: 'ouvert',
            reason: 'It is open.',
          },
        ],
      }),
      run('cat plots/table.csv', { with_suggestions: ['REV-001'] }),
      fauxAssistantMessage('Done.'),
    );
    service.send('Correct the table and read it.');
    service.answer((await question('asking')).id, true);
    await settled(service);
    expect(suggestion('REV-001')!.status).toBe('accepted');
    expect(read('plots/table.csv').toString()).toBe('lieu;état\ncafé;ouvert\n');
    expect(readCurrentState(paper).revisions.size).toBe(1);
  });
});

describe('KF-D103: "in the proposed version, I should be able to see the changed image": a run that did not reach the picture', () => {
  /** A figure made in two steps: a script draws its source, a build script makes the picture. */
  function addTwoSteps(): void {
    fs.mkdirSync(inPaper('figures/source'));
    fs.writeFileSync(inPaper('figures/source/results.svg'), '<svg>one</svg>\n');
    fs.writeFileSync(
      inPaper('analysis/draw.sh'),
      "printf '<svg>two</svg>\\n' > ../figures/source/results.svg\n",
    );
    fs.writeFileSync(
      inPaper('figures/build.sh'),
      '(cd ../analysis && sh draw.sh) && cp source/results.svg results.png\n',
    );
  }

  it('says that the paper’s picture is still the old one, to the person and to the model', async () => {
    addTwoSteps();
    const asked = await runOnce('sh draw.sh', { folder: 'analysis' });
    expect(asked.result).toBe(
      'Done in under a second. It wrote results.svg. The paper’s results.png is still the old one.',
    );
    expect(answered()).toContain(
      'It wrote these files of the project: figures/source/results.svg.',
    );
    expect(answered()).toContain(
      'figures/results.png, which the paper shows, was NOT made anew: the person still sees the old picture.',
    );
    expect(answered()).toContain('It printed nothing.');
    expect(answered()).not.toContain('It wrote nothing');
    // What is not the paper's own stays as the script left it.
    expect(read('figures/source/results.svg').toString()).toBe('<svg>two</svg>\n');
  });

  it('v1: the run that makes the picture too says nothing of the sort', async () => {
    addTwoSteps();
    const asked = await runOnce('sh build.sh', { folder: 'figures' });
    expect(asked.result).toBe(
      'Done in under a second. In Review: results.png, REV-001. It wrote results.svg.',
    );
    expect(answered()).not.toContain('NOT made anew');
    expect(answered()).toContain(
      'It wrote these files of the project: figures/source/results.svg.',
    );
  });

  it('v1b: nor does one that drew the very same picture again', async () => {
    addTwoSteps();
    fs.writeFileSync(inPaper('figures/results.png'), '<svg>two</svg>\n');
    const asked = await runOnce('sh build.sh', { folder: 'figures' });
    expect(asked.result).toBe('Done in under a second. It wrote results.svg.');
    expect(answered()).not.toContain('NOT made anew');
    // T28: beside a file that was written this is not said; both files are named.
    expect(answered()).not.toContain('Nothing in the paper’s own files changed');
    expect(answered()).toContain(
      'It wrote these files of the project: figures/source/results.svg.',
    );
    expect(answered()).toContain('there is no suggestion for it: figures/results.png.');
  });

  it('v2: a source made for the first time counts as well', async () => {
    addTwoSteps();
    fs.rmSync(inPaper('figures/source/results.svg'));
    const asked = await runOnce('sh draw.sh', { folder: 'analysis' });
    expect(asked.result).toBe(
      'Done in under a second. New: results.svg. The paper’s results.png is still the old one.',
    );
    expect(answered()).toContain('figures/results.png, which the paper shows, was NOT made anew');
  });

  it('v3: other files it wrote are named without a word on pictures; none are not mentioned', async () => {
    fs.writeFileSync(inPaper('analysis/summary.csv'), 'a,1\n');
    const asked = await runOnce("printf 'a,2\\n' > summary.csv", { folder: 'analysis' });
    expect(asked.result).toBe('Done in under a second. It wrote summary.csv.');
    expect(answered()).toContain('It wrote these files of the project: analysis/summary.csv.');
    expect(answered()).not.toContain('NOT made anew');

    const second = await runOnce('true');
    expect(second.result).toBe('Done in under a second.');
    // Only the first run's answer, still in the conversation, says so.
    expect(answered().split('It wrote these files')).toHaveLength(2);
  });

  it('v4: the script changed together with the run is not counted as written by it', async () => {
    addTwoSteps();
    pi.say(
      call('suggest_edits', {
        summary: 'Style',
        edits: [
          {
            file: 'analysis/style.txt',
            original: 'results.png',
            replacement: 'architecture.png',
            reason: 'Larger labels.',
          },
        ],
      }),
      run('true', { with_suggestions: ['REV-001'] }),
      fauxAssistantMessage('Done.'),
    );
    service.send('Redraw it, please.');
    service.answer((await question('asking')).id, true);
    await settled(service);
    expect((await asks())[0]!.result).toBe('Done in under a second.');
  });

  it('v5: a script and the paper’s text suggested in one group can be decided on apart', async () => {
    const figure = read('figures/results.png');
    const together = (file: string, original: string, replacement: string) => ({
      file,
      original,
      replacement,
      reason: 'Larger labels.',
      group: 'labels',
    });
    pi.say(
      call('suggest_edits', {
        summary: 'Larger labels',
        edits: [
          together('analysis/style.txt', 'results.png', 'architecture.png'),
          together('sections/results.tex', 'Results', 'Findings'),
        ],
      }),
      run('sh plot.sh', { folder: 'analysis', with_suggestions: ['REV-001'] }),
      fauxAssistantMessage('Done.'),
    );
    service.send('Redraw it, please.');
    const asked = await question('asking');
    expect(asked.parts.map(({ detail }) => detail)).toEqual(['REV-001']);
    service.answer(asked.id, true);
    await settled(service);
    expect(suggestion('REV-001')!.status).toBe('accepted');
    expect(suggestion('REV-002')!.status).toBe('pending');
    expect(suggestion('REV-003')!.assetOps).toHaveLength(1);
    expect(read('figures/results.png').equals(figure)).toBe(true);
  });

  it('v6: for an older group that holds both, the model is told how to go on', async () => {
    proposeRevisions(
      paper,
      { kind: 'agent', name: AGENT_NAME },
      {
        batchName: 'Larger labels',
        origin: 'agent_structured',
        revisions: [
          ['analysis/style.txt', 'results.png', 'architecture.png'],
          ['sections/results.tex', 'Results', 'Findings'],
        ].map(([file, old, made]) => ({
          groupId: 'labels',
          commentIds: [],
          explanation: 'Larger labels.',
          sourceOps: buildDiffSourceOps(
            read(file!).toString(),
            read(file!).toString().replace(old!, made!),
            file!,
          ),
        })),
      },
    );
    pi.say(
      run('sh plot.sh', { folder: 'analysis', with_suggestions: ['REV-001'] }),
      fauxAssistantMessage('Then so.'),
    );
    service.send('Redraw it, please.');
    await settled(service);
    expect(await asks()).toEqual([]);
    expect(answered()).toContain('which the person decides on in Review');
    expect(answered()).toContain('replaces: [\\"REV-001\\",\\"REV-002\\"]');
    expect(answered()).toContain('without a group');
  });

  it('v9: a drawing that lies beside the picture is not the paper’s: the next step works with the new one', async () => {
    fs.writeFileSync(inPaper('figures/results.svg'), '<svg>one</svg>\n');
    const draw = await runOnce("printf '<svg>two</svg>\\n' > results.svg", { folder: 'figures' });
    expect(draw.result).toBe(
      'Done in under a second. It wrote results.svg. The paper’s results.png is still the old one.',
    );
    expect(read('figures/results.svg').toString()).toBe('<svg>two</svg>\n');
    expect([...readCurrentState(paper).revisions.values()]).toEqual([]);

    const convert = await runOnce('cp results.svg results.png', { folder: 'figures' });
    expect(convert.result).toBe('Done in under a second. In Review: results.png, REV-001.');
    acceptRevisions(paper, ana, [nth(paper, 'REV-001')]);
    expect(read('figures/results.png').toString()).toBe('<svg>two</svg>\n');
  });

  it('v10: the same picture made again leaves the suggestion that waits as it is', async () => {
    const command = 'cp figures/architecture.png figures/results.png';
    await runOnce(command);
    const again = await runOnce(command);
    expect(again.result).toBe('Done in under a second. In Review: results.png, REV-001.');
    expect(answered()).toContain('figures/results.png (REV-001)');
    expect(readCurrentState(paper).revisions.size).toBe(1);
    expect(suggestion('REV-001')!.status).toBe('pending');

    // For a comment it did not answer before, it is suggested anew; so is another picture.
    const comment = createComment(paper, ana, {
      body: 'Redraw it.',
      anchor: { relPath: 'sections/results.tex', from: 0, to: 12 },
    });
    const answers = await runOnce(command, { comment_ids: [comment.commentId] });
    expect(answers.result).toContain('results.png, REV-002.');
    const other = await runOnce('echo other > figures/results.png');
    expect(other.result).toContain('results.png, REV-003.');
  });

  it('KF-D112 v1: pictures made anew that came out the same are named as such to the model, not left out', async () => {
    const again = 'cat results.png > "$TMPDIR/r" && cat "$TMPDIR/r" > results.png';
    await runOnce(`${again} && cp results.png architecture.png`, { folder: 'figures' });
    expect(answered()).toContain('figures/architecture.png (REV-001)');
    expect(answered()).toContain(
      'Made anew and the same as before, so there is no suggestion for it: figures/results.png.',
    );
  });

  it('KF-D112 v2: a file only touched, as a synced folder does after a change, is not called written', async () => {
    const run = await runOnce('chmod u+x analysis/plot.sh');
    expect(run.result).toBe('Done in under a second.');
    expect(answered()).not.toContain('It wrote');
  });

  it('KF-D113 v4: a run may name what it is about to make; a suggestion it names has to exist', async () => {
    pi.say(
      run('touch made.csv', { folder: 'analysis', with_suggestions: ['REV-077'] }),
      run('touch made.csv', { folder: 'analysis', why: 'Writes analysis/made.csv for the table.' }),
      fauxAssistantMessage('Done.'),
    );
    service.send('Redraw it, please.');
    service.answer((await question('asking')).id, true);
    await settled(service);
    expect((await asks()).map((asked) => asked.why)).toEqual([
      'Writes analysis/made.csv for the table.',
    ]);
    expect(pi.requests[1]).toContain('no suggestions in the review: REV-077');
    expect(fs.existsSync(path.join(paper, 'analysis/made.csv'))).toBe(true);
  });

  it('v7: the instructions ask for the step that makes the picture the paper shows', () => {
    expect(BASE_INSTRUCTIONS).toContain('the picture the paper shows');
    expect(BASE_INSTRUCTIONS).toContain('build script');
  });

  it('KF-D109 v5: a run is asked for with the command, not offered in a reply', () => {
    const reply = testTools(paper, {}).find(({ name }) => name === 'reply_to_comment')!;
    expect(JSON.stringify(reply.parameters)).toMatch(/if_approved.*run_command/);
    expect(BASE_INSTRUCTIONS).toContain('only the picture is old');
  });
});

describe('KF-D104: "allow all similar runs … Allow all executions": runs allowed ahead of time', () => {
  /** One round with one run in it that is not asked about. */
  async function runAllowed(command: string, more: object = {}): Promise<Ask> {
    pi.say(run(command, more), fauxAssistantMessage('Done.'));
    service.send('Once more, please.');
    await settled(service);
    return (await asks()).at(-1)!;
  }
  /** One round with one run the person is asked about, answered as given. */
  async function runAnswered(
    command: string,
    answer: [yes: boolean, always?: 'similar' | 'everything'],
    more: object = {},
  ): Promise<Ask> {
    pi.say(run(command, more), fauxAssistantMessage('Done.'));
    service.send('Redraw it, please.');
    const asked = await question('asking');
    service.answer(asked.id, ...answer);
    await settled(service);
    return asked;
  }
  const allowed = async () => (await service.state()).allowedRuns;
  beforeEach(() => fs.writeFileSync(inPaper('analysis/say.sh'), 'echo "$@" >> said.txt\n'));

  it('original: this script always: run again with other words after it, without a question', async () => {
    const asked = await runAnswered('sh say.sh one', [true, 'similar'], { folder: 'analysis' });
    expect(asked.similar).toBe('say.sh');
    expect(await allowed()).toEqual({
      everything: false,
      runs: [{ id: 'sh analysis/say.sh', name: 'say.sh' }],
    });

    // From another folder it is the same script.
    const second = await runAllowed('sh analysis/say.sh --dpi=300 two');
    expect(second).toMatchObject({ state: 'done', allowed: 'similar' });
    expect(read('said.txt').toString()).toBe('--dpi=300 two\n');
    expect(await asks()).toHaveLength(2);
  });

  it('v1: another script, or the same with something else behind it, is still asked about', async () => {
    await runAnswered('sh say.sh one', [true, 'similar'], { folder: 'analysis' });
    for (const command of ['sh plot.sh', 'sh say.sh two; touch more.txt', 'bash say.sh two']) {
      await runAnswered(command, [false], { folder: 'analysis' });
    }
    expect((await asks()).map(({ state }) => state)).toEqual(['done', 'no', 'no', 'no']);
    expect(fs.existsSync(inPaper('analysis/more.txt'))).toBe(false);
  });

  it('v2: a command that is no plain script is allowed as it stands, word for word', async () => {
    const asked = await runAnswered('echo one && echo two', [true, 'similar']);
    expect(asked.similar).toBeUndefined();
    expect((await allowed()).runs).toEqual([
      { id: expect.any(String) as string, name: 'echo one && echo two' },
    ]);
    expect(await runAllowed('echo one && echo two')).toMatchObject({ allowed: 'similar' });
    await runAnswered('echo one && echo three', [false]);
  });

  /** A change to the script's settings that the next run needs. */
  const changeStyle = (id: string, from: string, to: string) =>
    [
      call('suggest_edits', {
        summary: 'Style',
        edits: [{ file: 'analysis/style.txt', original: from, replacement: to, reason: 'Labels.' }],
      }),
      run('sh plot.sh', { folder: 'analysis', with_suggestions: [id] }),
    ] as const;

  it('v3: a script allowed always is still asked about when the run changes it first', async () => {
    await runAnswered('sh plot.sh', [true, 'similar'], { folder: 'analysis' });
    pi.say(
      ...changeStyle('REV-001', 'results.png', 'architecture.png'),
      fauxAssistantMessage('Done.'),
    );
    service.send('Larger labels.');
    const asked = await question('asking');
    expect(asked.parts).toHaveLength(1);
    service.answer(asked.id, false);
    await settled(service);
    expect(suggestion('REV-001')!.status).toBe('pending');
  });

  it('v4: everything: nothing is asked; a script’s change goes in, the figure waits in Review', async () => {
    const figure = read('figures/results.png');
    await runAnswered('true', [true, 'everything']);
    expect(await allowed()).toEqual({ everything: true, runs: [] });
    pi.say(
      ...changeStyle('REV-001', 'results.png', 'architecture.png'),
      fauxAssistantMessage('Done.'),
    );
    service.send('Larger labels.');
    await settled(service);
    expect((await asks()).at(-1)).toMatchObject({
      state: 'done',
      allowed: 'everything',
      parts: [{ title: 'style.txt', detail: 'REV-001' }],
    });
    // In the history it is the agent's doing, on their behalf, with what they pressed.
    expect(suggestion('REV-001')).toMatchObject({
      status: 'accepted',
      decision: {
        actor: {
          kind: 'agent',
          name: AGENT_NAME,
          onBehalfOf: 'Ana',
          instruction: RUN_EVERYTHING,
        },
      },
    });
    expect(suggestion('REV-002')!.status).toBe('pending');
    expect(read('figures/results.png').equals(figure)).toBe(true);
  });

  it('v5: a paper where agents decide nothing is asked about a script’s change all the same', async () => {
    updateReviewSettings(paper, { delegatedDecisions: 'off' });
    await runAnswered('true', [true, 'everything']);
    expect(await runAllowed('true')).toMatchObject({ allowed: 'everything' });
    pi.say(
      ...changeStyle('REV-001', 'results.png', 'architecture.png'),
      fauxAssistantMessage('Done.'),
    );
    service.send('Larger labels.');
    service.answer((await question('asking')).id, true);
    await settled(service);
    expect(withoutComputer(suggestion('REV-001')!.decision!.actor)).toEqual({
      kind: 'human',
      name: 'Ana',
    });
  });

  it.each([
    ['cannot be opened', (file: string) => fs.chmodSync(file, 0o000)],
    ['are cut short', (file: string) => fs.truncateSync(file, 30)],
    [
      'were lost and made again',
      (file: string) => {
        fs.rmSync(file);
        ensureProjectIdentity(paper);
      },
    ],
  ])(
    'v5, settings that %s: a script’s change is asked about, and only a yes accepts it',
    async (_what, damage) => {
      await runAnswered('true', [true, 'everything']);
      const [suggests, runs] = changeStyle('REV-001', 'results.png', 'architecture.png');
      pi.say(suggests, fauxAssistantMessage('Suggested.'));
      service.send('Larger labels.');
      await settled(service);
      damage(inPaper('palimtex/config.json'));

      pi.say(runs, fauxAssistantMessage('Then not.'));
      service.send('Run it.');
      const asked = await question('asking');
      expect(asked.parts).toHaveLength(1);
      expect(suggestion('REV-001')!.status).toBe('pending');
      expect(read('analysis/style.txt').toString()).toBe('results.png\n');
      service.answer(asked.id, true);
      await settled(service);
      expect(withoutComputer(suggestion('REV-001')!.decision!.actor)).toEqual({
        kind: 'human',
        name: 'Ana',
      });
    },
  );

  it('v6: kept on this computer over a restart, and never in the paper’s folder', async () => {
    const files = () => fs.readdirSync(paper, { recursive: true }).map(String).sort();
    await runAnswered('sh analysis/say.sh', [true, 'similar']);
    const before = files();
    await runAnswered('true', [true, 'everything']);
    expect(files()).toEqual(before);

    service.dispose();
    service = newService();
    expect(await allowed()).toMatchObject({ everything: true, runs: [{ name: 'say.sh' }] });
    expect(await runAllowed('true')).toMatchObject({ allowed: 'everything' });
  });

  it('v7: taken back, one or all, it asks again', async () => {
    await runAnswered('sh analysis/say.sh', [true, 'similar']);
    await runAnswered('true', [true, 'similar']);
    service.askAgain((await allowed()).runs[0]!.id);
    await runAnswered('sh analysis/say.sh', [true, 'everything']);
    expect(await runAllowed('true')).toMatchObject({ state: 'done' });
    service.askAgain();
    expect(await allowed()).toEqual({ everything: false, runs: [] });
    await runAnswered('true', [false]);
  });

  it('v8: Stop ends a run nobody was asked about, and a skill is asked about always', async () => {
    await runAnswered('true', [true, 'everything']);
    pi.say(run('sleep 30'), fauxAssistantMessage('Stopped, then.'));
    service.send('Again.');
    service.answer((await question('running')).id, false);
    await settled(service);
    expect((await asks()).at(-1)).toMatchObject({ state: 'stopped', allowed: 'everything' });
  });

  it('v9: what counts as the same script', () => {
    const similar = (command: string, folder = '') => similarRun(paper, command, folder);
    const script = { id: 'python3 analysis/fig.py', name: 'fig.py', script: true };
    fs.writeFileSync(inPaper('analysis/fig.py'), '');
    expect(similar('python3 analysis/fig.py')).toEqual(script);
    expect(similar('python3 ./fig.py --out ../figures/a.png 3', 'analysis')).toEqual(script);
    expect(similar('analysis/plot.sh').id).toBe('analysis/plot.sh');
    expect(similar('../analysis/plot.sh', 'figures').id).toBe('analysis/plot.sh');
    expect(similar('../.venv/bin/python fig.py', 'analysis').id).toBe(
      '.venv/bin/python analysis/fig.py',
    );
    for (const other of [
      'python3 -c print(1) analysis/fig.py',
      'python3 -m fig',
      'python3 analysis/fig.py | tee log',
      'python3 analysis/fig.py $HOME',
      'python3 analysis/fig.py `id`',
      'python3 analysis/fig.py\nrm x',
      'python3 analysis/fig.py --out=/etc/hosts',
      'python3 analysis/fig.py ../../elsewhere',
      'PYTHONPATH=x python3 analysis/fig.py',
      'python3 analysis/missing.py',
      'python3 ../outside.py',
      'make figures',
      'rm analysis/fig.py',
    ]) {
      expect(similar(other), other).not.toHaveProperty('script');
      expect(similar(other).id, other).not.toBe(similar(other, 'analysis').id);
    }
  });
});

describe('what a command writes', () => {
  const output = (...chunks: string[]) => {
    const all = new CommandOutput();
    for (const chunk of chunks) all.add(chunk);
    return all;
  };

  it('reads without colours, and a progress bar as it stands', () => {
    expect(
      output('\x1b[32mok\x1b[0m\r\n', '10%\r', '60%\r100%\r\n', '\x1b]0;title\x07end\x07').end(100),
    ).toBe('ok\n100%\nend');
    expect(output('10%\r20%\r').end(100)).toBe('20%');
  });

  it('keeps the beginning and the end of a very long one', () => {
    const long = output(
      'first\n',
      ...Array.from({ length: 5000 }, () => 'x'.repeat(99) + '\n'),
      'last',
    );
    expect(long.startAndEnd(1000)).toMatch(/^first\n[^]*left out[^]*\nlast$/);
    expect(long.startAndEnd(1000).length).toBeLessThan(1100);
    expect(long.end(50)).toMatch(/^…x+\nlast$/);
  });
});

it('the agent’s name is on what a command made', async () => {
  await runOnce('cp figures/architecture.png figures/results.png');
  const state = readCurrentState(paper);
  const revision = state.revisions.get(nth(paper, 'REV-001'))!;
  expect(state.batches.get(revision.batchId)!.provenance.author).toBe(AGENT_NAME);
  expect(revision.explanation).toBe(
    'Redraws the figure. (Made by cp figures/architecture.png figures/results.png)',
  );
});
