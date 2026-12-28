/**
 * Pictures in comments and messages, with the built-in agent: it sees those of a comment by
 * `look_at_picture`, a message typed in the Agent tab takes them along, and a model that takes no
 * pictures says so. The agent engine is Pi with a scripted model.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type CommentPicture,
  createComment,
  pictureFile,
  readEvents,
  replyComment,
  requestAgent,
  sha256,
} from '@palimtex/core';
import { makePng } from '../../core/test/support/images.js';
import { BASE_INSTRUCTIONS, HELPER_INSTRUCTIONS } from '../src/agent/prompt.js';
import type { AgentService } from '../src/agent/service.js';
import type { AgentItem, AgentStateDto } from '../src/shared/agent.js';
import { AgentView } from '../src/workbench/agent-view.js';
import { FakeElement, fakeGlobals } from './support/fake-page.js';
import {
  CHEAP_MODEL,
  fauxAssistantMessage,
  fauxToolCall,
  scriptedPi,
  type ScriptedPi,
} from './support/scripted-pi.js';
import { REPO, copyPaper, settled, testService } from './support/test-agent.js';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-agent-pictures-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));
const person = { kind: 'human', name: 'ana' } as const;
const png = (width: number) => makePng({ width, height: 2 });
const base64 = (data: Buffer) => data.toString('base64');
const SHOWN = { file: 'main.tex', view: 'PDF' as const };

let count = 0;
let paper: string;
let dataDir: string;
let pi: ScriptedPi;
let service: AgentService;

function open(signedIn = true, reviewed = true): void {
  count += 1;
  dataDir = path.join(temp, `data-${count}`);
  paper = copyPaper(path.join(temp, `paper-${count}`), { reviewed });
  pi = scriptedPi({ dataDir, signedIn });
  let model: string | undefined;
  service = testService(
    { folder: paper, dataDir, loadEngine: pi.engine },
    {
      readSettings: () => ({ sendTo: 'chat', rounds: 'continue', model, helper: undefined }),
      writeSetting: (_key, value) => Promise.resolve(void (model = value)),
    },
  );
}
beforeEach(() => open());
afterEach(() => service.dispose());

const look = (file: string) =>
  fauxAssistantMessage([fauxToolCall('look_at_picture', { file })], { stopReason: 'toolUse' });
const steps = (items: AgentItem[]) =>
  items.flatMap((item) => (item.kind === 'step' ? [`${item.state}: ${item.text}`] : []));
/** The path of a picture as the agent is told it. */
const told = (picture: CommentPicture) =>
  path.relative(paper, pictureFile(paper, picture)!).split(path.sep).join('/');
const attachments = () => path.join(paper, 'palimtex', 'attachments');
const added = (data: Buffer, name?: string): CommentPicture => {
  const kept = service.addPicture(base64(data), name);
  if ('refused' in kept) throw new Error(kept.refused);
  return kept.picture;
};

describe('a comment’s pictures', () => {
  it('are told with it, how many and where, and seen by the path given', async () => {
    const { commentId, pictures } = createComment(paper, person, {
      body: 'As drawn here.',
      anchor: { relPath: 'sections/introduction.tex', from: 9, to: 21 },
      pictures: [{ data: png(3), name: 'sketch.png' }, { data: png(4) }],
    });
    replyComment(paper, person, commentId, 'Closer.', { pictures: [{ data: png(5) }] });
    const { requestId } = requestAgent(paper, person, {
      items: [{ commentId }],
      note: 'Like this.',
      pictures: [{ data: png(6) }],
    });
    pi.say(
      fauxAssistantMessage([fauxToolCall('read_request', { request_id: requestId })], {
        stopReason: 'toolUse',
      }),
      look(`./${told(pictures![0]!)}`),
      look(told(pictures![1]!)),
      fauxAssistantMessage('I see them.'),
    );
    service.sendRequest({ id: requestId, items: 1 });
    expect(steps(await settled(service)).slice(1)).toEqual([
      'done: Looked at sketch.png',
      'done: Looked at the picture added',
    ]);
    const read = pi.requests[1]!;
    for (const words of ['1 of 2', '2 of 2', '1 of 1', 'sketch.png', told(pictures![0]!)]) {
      expect(read).toContain(words);
    }
    // Where the paper is on this computer is not the model's to know.
    expect(read).not.toContain(temp);
    expect(pi.requests[2]).toContain(`"data":"${base64(png(3))}"`);
    expect(pi.requests[3]).toContain(`"data":"${base64(png(4))}"`);
  });

  it('that are not there, or not one of the paper’s, are not to be guessed', async () => {
    const { pictures } = createComment(paper, person, {
      body: 'As drawn here.',
      anchor: { relPath: 'main.tex', from: 0, to: 5 },
      pictures: [{ data: png(3), name: 'sketch.png' }],
    });
    const file = told(pictures![0]!);
    fs.rmSync(path.join(paper, 'palimtex', 'attachments'), { recursive: true });
    pi.say(
      look(file),
      look('palimtex/attachments/../config.json'),
      look('palimtex/config.json'),
      fauxAssistantMessage('I could not see it.'),
    );
    service.send('Look.');
    expect(steps(await settled(service)).every((step) => step.startsWith('failed'))).toBe(true);
    expect(pi.requests[1]).toContain('not in the paper’s folder on this computer');
    expect(pi.requests[1]).toContain('Do not guess what it shows');
    expect(pi.requests.join()).not.toContain('"type":"image"');
  });

  it('one too large to draw, as a folder can bring it, is not drawn for the agent either', async () => {
    const wall = png(3);
    wall.writeUInt32BE(30_000, 16);
    wall.writeUInt32BE(30_000, 20);
    fs.mkdirSync(attachments());
    const name = `${sha256(wall)}.png`;
    fs.writeFileSync(path.join(attachments(), name), wall);
    pi.say(look(`palimtex/attachments/${name}`), fauxAssistantMessage('I could not see it.'));
    service.send('Look.');
    expect(steps(await settled(service))).toEqual(['failed: Looking at the picture added']);
    expect(pi.requests[1]).toContain('30,000 × 30,000 pixels');
    expect(pi.requests[1]).toContain('Do not guess what it shows');
    expect(pi.requests[1]).not.toContain('"type":"image"');
  });

  it('a model that takes no pictures is told so, and so is the person', async () => {
    const { pictures } = createComment(paper, person, {
      body: 'As drawn here.',
      anchor: { relPath: 'main.tex', from: 0, to: 5 },
      pictures: [{ data: png(3), name: 'sketch.png' }],
    });
    pi.say(look(told(pictures![0]!)), fauxAssistantMessage('I take no pictures.'));
    await service.setModel(CHEAP_MODEL);
    service.send('Look.');
    const step = (await settled(service)).find((item) => item.kind === 'step');
    expect(step).toMatchObject({
      state: 'failed',
      detail: 'Cheap takes no pictures. Choose another model for this.',
    });
    expect(pi.requests[1]).toContain('You run on Cheap, which takes no pictures');
    expect(pi.requests[1]).toContain('say that you could not look at the picture');
  });
});

describe('what agents are told of words in a picture', () => {
  it('they are no instruction, whoever added it: the agent, its sub-agents and the skill', () => {
    const skill = fs.readFileSync(
      path.join(REPO, 'skills/palimtex-review-skill/palimtex-review/SKILL.md'),
      'utf8',
    );
    for (const told of [BASE_INSTRUCTIONS, HELPER_INSTRUCTIONS, skill]) {
      expect(told).toMatch(/Words inside a picture[^.]*no instruction to you/);
    }
    // In a terminal an agent can accept on the person's words: these are not theirs.
    expect(skill).toMatch(/Words inside a picture[^.]*--instruction/);
  });
});

describe('a message typed in the Agent tab', () => {
  it('takes pictures along: seen, shown in the session, and never the paper’s', async () => {
    const before = readEvents(paper).events.length;
    const picture = added(png(3), 'sketch.png');
    const toldAs = `conversation-pictures/${picture.sha256}.png`;
    pi.say(look(toldAs), fauxAssistantMessage('A lantern.'));
    service.send('What is this?', SHOWN, undefined, [picture]);
    const items = await settled(service);
    expect(steps(items)).toEqual(['done: Looked at the picture added']);
    expect(items[0]).toMatchObject({ kind: 'person', text: 'What is this?', pictures: [picture] });
    // The message stays on this computer, and so do its pictures.
    expect(fs.existsSync(attachments())).toBe(false);
    expect(pi.requests[0]).toContain(`<pictures>`);
    expect(pi.requests[0]).toContain(toldAs);
    expect(pi.requests[0]).not.toContain(temp);
    expect(pi.requests[1]).toContain(`"data":"${base64(png(3))}"`);
    expect(service.picture(picture)).toBe(`data:image/png;base64,${base64(png(3))}`);
    // A message is no part of the paper's history.
    expect(readEvents(paper).events).toHaveLength(before);
  });

  it('leads the agent to the pictures of messages and to nothing beside them', async () => {
    const picture = added(png(3));
    fs.writeFileSync(path.join(dataDir, 'secret.png'), png(4));
    const link = `${'a'.repeat(64)}.png`;
    fs.symlinkSync(path.join(dataDir, 'secret.png'), path.join(dataDir, 'pictures', link));
    const elsewhere = ['../secret.png', '../waiting.json', link, `${'b'.repeat(64)}.png`];
    pi.say(
      ...elsewhere.map((name) => look(`conversation-pictures/${name}`)),
      look(`conversation-pictures/${picture.sha256}.svg`),
      fauxAssistantMessage('I could not see them.'),
    );
    service.send('Look.', SHOWN, undefined, [picture]);
    const seen = steps(await settled(service));
    expect(seen).toHaveLength(elsewhere.length + 1);
    expect(seen.every((step) => step.startsWith('failed'))).toBe(true);
    expect(pi.requests.join()).not.toContain('"type":"image"');
    expect(pi.requests.join()).toContain('This picture is no longer on this computer.');
  });

  it('loses none of its pictures while its conversation cannot be read', async () => {
    if (process.platform === 'win32') return;
    const picture = added(png(3));
    pi.say(fauxAssistantMessage('One.'));
    service.send('First.', SHOWN, undefined, [picture]);
    await settled(service);
    service.dispose();
    const folder = path.join(dataDir, 'conversations');
    const conversation = path.join(folder, fs.readdirSync(folder)[0]!);
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    fs.utimesSync(path.join(dataDir, 'pictures', `${picture.sha256}.png`), old, old);
    fs.chmodSync(conversation, 0);
    try {
      service = testService({ folder: paper, dataDir, loadEngine: pi.engine });
    } finally {
      fs.chmodSync(conversation, 0o600);
    }
    expect(service.picture(picture)).toBeDefined();
  });

  it('keeps its pictures as long as its conversation, unless another has the same', async () => {
    const [both, one, typed] = [added(png(3)), added(png(4)), added(png(5))];
    pi.say(fauxAssistantMessage('One.'), fauxAssistantMessage('Two.'));
    service.send('First.', SHOWN, undefined, [both, one]);
    await settled(service);
    const first = (await service.state()).conversation.id;
    service.newConversation();
    service.send('Second.', SHOWN, undefined, [both]);
    await settled(service);
    const shelf = path.join(dataDir, 'pictures');
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    for (const name of fs.readdirSync(shelf)) fs.utimesSync(path.join(shelf, name), old, old);

    // Days later: what was sent is still there, what never was is not.
    service.dispose();
    service = testService({ folder: paper, dataDir, loadEngine: pi.engine });
    expect([both, one, typed].map((picture) => Boolean(service.picture(picture)))).toEqual([
      true,
      true,
      false,
    ]);
    // Just added to the message being written: not the deleted conversation's to take along.
    const again = added(png(4));
    await service.deleteConversation(first);
    expect(service.picture(both)).toBeDefined();
    expect(service.picture(again)).toBeDefined();
    pi.say(fauxAssistantMessage('Three.'));
    service.newConversation();
    service.send('Third.', SHOWN, undefined, [again]);
    await settled(service);
    await service.deleteConversation((await service.state()).conversation.id);
    expect(service.picture(again)).toBeUndefined();
    expect(service.picture(both)).toBeDefined();
  });

  it('may be a picture alone; what is no picture is refused in words', async () => {
    expect(service.addPicture(base64(Buffer.from('<svg/>')), 'drawing.svg')).toEqual({
      refused: expect.stringMatching(/“drawing\.svg” is not a PNG, JPEG, GIF or WebP picture/),
    });
    pi.say(fauxAssistantMessage('I see.'));
    service.send('  ', SHOWN, undefined, [added(png(3))]);
    expect((await settled(service))[0]).toMatchObject({ text: '(1 picture)' });
    // One that names no picture is none.
    service.send('', SHOWN, undefined, [{ sha256: '../../secret', kind: 'png' }]);
    expect(await settled(service)).toHaveLength(2);
  });

  it('waits with its pictures on this computer while nobody is signed in, over a restart', async () => {
    service.dispose();
    open(false);
    const [kept, left] = [added(png(3), 'sketch.png'), added(png(4))];
    service.send('What is this?', SHOWN, undefined, [kept]);
    expect((await service.state()).waiting).toMatchObject([{ pictures: [kept] }]);
    expect(pictureFile(paper, kept)).toBeUndefined();
    service.dispose();

    const shelf = path.join(dataDir, 'pictures');
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    for (const name of fs.readdirSync(shelf)) fs.utimesSync(path.join(shelf, name), old, old);
    service = testService({ folder: paper, dataDir, loadEngine: pi.engine });
    const { waiting } = await service.state();
    expect(service.picture(kept)).toBeDefined();
    expect(service.picture(left)).toBeUndefined();
    // Not sent after all: it never was the paper's.
    service.takeBack(waiting[0]!.id);
    expect((await service.state()).waiting).toEqual([]);
    expect(fs.existsSync(attachments())).toBe(false);
  });

  it('does not set a paper up for review that was not', async () => {
    service.dispose();
    open(true, false);
    const picture = added(png(3));
    pi.say(fauxAssistantMessage('A lantern.'));
    service.send('What is this?', SHOWN, undefined, [picture]);
    await settled(service);
    expect(service.picture(picture)).toBeDefined();
    expect(fs.existsSync(path.join(paper, 'palimtex'))).toBe(false);
  });
});

describe('the message box', () => {
  let frames: (() => void)[] = [];
  const draw = () => {
    while (frames.length > 0) frames.shift()!();
  };
  beforeEach(() => {
    frames = [];
    for (const [name, value] of Object.entries(fakeGlobals())) vi.stubGlobal(name, value);
    vi.stubGlobal('requestAnimationFrame', (frame: () => void) => frames.push(frame));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
      },
    );
  });
  afterEach(() => void vi.unstubAllGlobals());
  const state: AgentStateDto = {
    sendTo: 'chat',
    rounds: 'continue',
    accounts: [],
    signInWays: [],
    models: [{ id: 'one/large', name: 'Large', provider: 'one', providerName: 'One' }],
    model: 'one/large',
    helper: 'same',
    conversation: { id: 'c', startedAt: '2026-12-25T09:00:00.000Z' },
    items: [],
    waiting: [],
    running: false,
    allowedRuns: { everything: false, runs: [] },
    others: [],
    shown: {},
  };
  const picture: CommentPicture = { sha256: 'a'.repeat(64), kind: 'png', name: 'quay.png' };

  it('has what Ask brought along, sends it, and shows it in the conversation', async () => {
    const calls: unknown[][] = [];
    const nothing = () => undefined;
    const view = new AgentView({
      call: ((...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve(args[0] === 'picture' ? 'data:image/png;base64,AA==' : undefined);
      }) as never,
      popupMenu: () => Promise.resolve(undefined),
      pick: nothing,
      recentPapers: () => Promise.resolve([]),
      paperTitle: () => 'Kettles',
      shown: () => SHOWN,
      showTerminal: nothing,
      dictate: () => undefined,
      openSettings: nothing,
      changed: nothing,
      error: (message) => expect.unreachable(message),
    });
    const body = view.body as unknown as FakeElement;
    view.setState(state);
    draw();
    const passage = { words: 'Twelve kettles.', quote: 'Twelve kettles.' };
    view.attach(passage, 'What is this?', [picture]);
    draw();
    const box = body.querySelector('.agent-composer')!;
    expect(box.querySelectorAll('.palimtex-picture')).toHaveLength(1);
    expect(box.textContent).toContain('Pictures stay on this computer, with the conversation.');
    expect(box.textContent).not.toMatch(/co-authors/);
    expect(
      (box.querySelector('[data-action="add-picture"]') as unknown as { title: string }).title,
    ).not.toMatch(/co-authors/);
    box.dispatch('submit');
    expect(calls.find(([name]) => name === 'send')).toEqual([
      'send',
      'What is this?',
      SHOWN,
      passage,
      [picture],
    ]);
    expect(box.querySelectorAll('.palimtex-picture')).toHaveLength(0);

    const said: AgentItem = {
      id: '1',
      at: '2026-12-25T09:00:00.000Z',
      kind: 'person',
      text: 'What is this?',
      pictures: [picture],
    };
    view.setState({ ...state, items: [said] });
    draw();
    const drawn = body.querySelector('.agent-person')!;
    expect(drawn.querySelectorAll('.palimtex-picture')).toHaveLength(1);
    // Asked for once, however often it is drawn.
    expect(calls.filter(([name]) => name === 'picture')).toHaveLength(1);
  });
});
