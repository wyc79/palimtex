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
  acceptRevisions,
  createComment,
  readCurrentState,
  rejectRevision,
  requestAgent,
} from '@palimtex/core';
import {
  fauxAssistantMessage,
  fauxToolCall,
  scriptedPi,
  type ScriptedPi,
} from './support/scripted-pi.js';
import { CommandOutput } from '../src/agent/command-output.js';
import { isSamePicture } from '../src/agent/kept-files.js';
import { AGENT_NAME } from '../src/agent/tool-parts.js';
import type { AgentService } from '../src/agent/service.js';
import type { AgentItem, AgentSessionState } from '../src/shared/agent.js';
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
const suggestion = (id: string) => readCurrentState(paper).revisions.get(id);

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

const asks = async () =>
  (await service.state()).items.filter((item): item is Ask => item.kind === 'ask');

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
const answered = () => pi.requests.at(-1)!;

beforeEach(() => {
  paper = copyPaper(path.join(temp, `paper-${++count}`), { reviewed: true });
  addFigureScript();
  pi = scriptedPi({ dataDir: path.join(temp, `data-${count}`) });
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
    expect(looked).toMatchObject({ text: 'Looked at results.png as REV-002 would make it' });
    const seen = pi.requests.at(-2)!;
    expect(seen).toContain(read('figures/architecture.png').toString('base64'));
    expect(seen).not.toContain(figure.toString('base64'));

    acceptRevisions(paper, ana, ['REV-002']);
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
      'There is no suggestion REV-009.',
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
    rejectRevision(paper, ana, 'REV-001');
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
  const revision = state.revisions.get('REV-001')!;
  expect(state.batches.get(revision.batchId)!.provenance.author).toBe(AGENT_NAME);
  expect(revision.explanation).toBe(
    'Redraws the figure. (Made by cp figures/architecture.png figures/results.png)',
  );
});
