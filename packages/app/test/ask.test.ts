/**
 * Ask on words selected in the paper, from the Agent tab on (what the views and their hosts send
 * is in extension-on-layer.test.ts and in the extension's pdf-replace.test.ts): the passage in
 * the message box, one message for a question picked or typed, and what the agent is given.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fauxAssistantMessage,
  fauxToolCall,
  scriptedPi,
  type ScriptedPi,
} from './support/scripted-pi.js';
import { FakeElement, fakeGlobals } from './support/fake-page.js';
import { copyPaper, settled, testService } from './support/test-agent.js';
import { makePng } from '../../core/test/support/images.js';
import { attachedPassage } from '../src/host/agent.js';
import type { AgentService, AgentServiceOptions } from '../src/agent/service.js';
import {
  PASSAGE_LIMIT,
  PASSAGE_QUESTIONS,
  type AgentPassage,
  type AgentStateDto,
} from '../src/shared/agent.js';
import { AgentView } from '../src/workbench/agent-view.js';

const PASSAGE: AgentPassage = {
  words: 'Twelve kettles boiled in 3 minutes.',
  quote: 'Twelve \\emph{kettles} boiled in $3$ minutes.',
  file: 'sections/introduction.tex',
  line: 4,
  section: 'Introduction',
};

describe('a passage in the message box', () => {
  const state = (more: Partial<AgentStateDto> = {}): AgentStateDto => ({
    sendTo: 'chat',
    shown: {},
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
    ...more,
  });
  let frames: (() => void)[] = [];
  /** What the page draws at its next frame. */
  const draw = () => {
    while (frames.length > 0) frames.shift()!();
  };

  beforeEach(() => {
    frames = [];
    FakeElement.focused = undefined;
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

  /** The Agent tab, told its first state unless that is still to come (`null`). */
  function agentTab(first: AgentStateDto | null = state()) {
    const calls: unknown[][] = [];
    const nothing = () => undefined;
    const view = new AgentView({
      call: ((...args: unknown[]) => {
        calls.push(args);
        // Everything asked for is in the paper, and every picture on this computer.
        const answers = { showItem: true, picture: 'data:image/png;base64,AA==' };
        return Promise.resolve(answers[args[0] as keyof typeof answers]);
      }) as never,
      popupMenu: () => Promise.resolve(undefined),
      pick: nothing,
      recentPapers: () => Promise.resolve([]),
      paperTitle: () => 'Kettles',
      shown: () => ({ file: 'main.tex', view: 'PDF' }),
      showTerminal: nothing,
      dictate: () => undefined,
      openSettings: nothing,
      changed: nothing,
      error: (message) => expect.unreachable(message),
    });
    const body = view.body as unknown as FakeElement;
    const part = (name: string) => body.querySelector(`.${name}`)!;
    const button = (label: string) =>
      [...body.querySelectorAll('.button')].find((element) => element.textContent === label);
    if (first) view.setState(first);
    draw();
    return {
      view,
      body,
      part,
      button,
      calls,
      sent: () => calls.filter(([name]) => name === 'send'),
    };
  }

  it('shows its section, words and place, with the cursor in the box, from any page of the tab', () => {
    const { view, part } = agentTab();
    expect(part('agent-attached').classList.contains('hidden')).toBe(true);
    view.open('memory');
    draw();

    view.attach(PASSAGE);
    draw();
    expect(part('agent-composer').children).toContain(part('agent-attached'));
    expect(part('agent-attached').classList.contains('hidden')).toBe(false);
    expect(part('agent-passage-section').textContent).toBe('Introduction');
    expect(part('agent-passage-words').textContent).toBe('Twelve kettles boiled in 3 minutes.');
    expect(part('agent-passage-line').textContent).toBe('sections/introduction.tex, line 4');
    expect(FakeElement.focused).toBe(part('agent-input'));
  });

  it('the chat names comments and suggestions as Review does; a press shows them by their numbers', () => {
    const at = '2026-12-25T09:00:00.000Z';
    const [comment, change, request] = ['C-k7qm-012', 'REV-k7qm-013', 'SEND-k7qm-002'];
    const [pdf, round] = ['BLD-k7qm-000042', 'R-k7qm-003'];
    const { body, calls } = agentTab(
      state({
        items: [
          {
            ...{ id: 'a', at, kind: 'step', tool: 'read_request', state: 'done' },
            text: `Read ${request}`,
          },
          {
            ...{ id: 'b', at, kind: 'step', tool: 'suggest_edits', state: 'done', notable: true },
            ...{ text: `Suggested 1 edit: ${change}`, detail: `For ${comment}.` },
          },
          {
            id: 'c',
            at,
            kind: 'agent',
            text: `**${change}** answers ${comment}. C-k7qm-099 does not.`,
          },
          // As models often write them.
          {
            id: 'd',
            at,
            kind: 'agent',
            text: `In \`${pdf}\`, from \`${round}\`, \`${change}\` shows; \`palimtex comments\` lists.`,
          },
        ],
        shown: {
          ...{ [comment]: 'Ann · 12', [change]: 'PalimTeX agent · 13', [request]: 'Request 2' },
          ...{ [pdf]: 'PDF 42', [round]: 'Round 3' },
        },
      }),
    );
    const words = body.textContent;
    expect(words).toContain('Read Request 2');
    expect(words).toContain('Suggested 1 edit: PalimTeX agent · 13');
    expect(words).toContain('For Ann · 12.');
    expect(words).toContain('PalimTeX agent · 13 answers Ann · 12.');
    expect(words).toContain(
      'In PDF 42, from Round 3, PalimTeX agent · 13 shows; palimtex comments lists.',
    );
    expect(words).not.toMatch(new RegExp([comment, change, request, pdf, round].join('|')));
    const links = [...body.querySelectorAll('.item-link')];
    expect(links.filter((link) => link.textContent === 'PalimTeX agent · 13')).toHaveLength(3);
    links.find((link) => link.textContent === 'Ann · 12')!.click();
    expect(calls).toContainEqual(['showItem', comment]);
  });

  it('has the cursor also when the tab is opened for the first time', () => {
    const { view, part } = agentTab(null);
    view.attach(PASSAGE);
    draw();
    expect(FakeElement.focused).toBeUndefined(); // there is no box to write in yet
    view.setState(state());
    draw();
    expect(FakeElement.focused).toBe(part('agent-input'));
  });

  it.each(PASSAGE_QUESTIONS)('“%s” is sent as it is picked, once, with the passage', (question) => {
    const { view, part, button, sent } = agentTab();
    view.attach(PASSAGE);
    draw();
    button(question)!.click();
    draw();
    expect(sent()).toEqual([['send', question, { file: 'main.tex', view: 'PDF' }, PASSAGE]]);
    // The next message is not about it any more.
    expect(part('agent-attached').classList.contains('hidden')).toBe(true);
    expect(button(question)).toBeUndefined();
  });

  it('goes with what the person types, and with what they had typed beside the words', () => {
    const { view, part, sent } = agentTab();
    part('agent-input').value = 'One thing first.';
    view.attach(PASSAGE, 'Why three minutes?');
    draw();
    expect(sent()).toEqual([]);
    expect(part('agent-input').value).toBe('One thing first.\nWhy three minutes?');
    part('agent-composer').dispatch('submit');
    expect(sent()).toEqual([
      ['send', 'One thing first.\nWhy three minutes?', expect.anything(), PASSAGE],
    ]);
    part('agent-input').value = 'And in general?';
    part('agent-composer').dispatch('submit');
    expect(sent().at(-1)).toEqual(['send', 'And in general?', expect.anything()]);
  });

  it('can be taken off, gives way to the next one, and says when it is cut or its file not saved', () => {
    const { view, body, part, button, sent } = agentTab();
    view.attach(PASSAGE);
    view.attach({ words: 'Another.', quote: 'Another.', page: 3, cut: true, unsaved: true });
    draw();
    expect(body.querySelectorAll('.agent-passage')).toHaveLength(1);
    expect(body.querySelectorAll('.agent-passage-line').map((line) => line.textContent)).toEqual([
      'Page 3',
      'Too long to attach whole: the first 12,000 characters are.',
      'The file has changes that are not saved.',
    ]);
    button('Remove')!.click();
    draw();
    expect(part('agent-attached').classList.contains('hidden')).toBe(true);
    expect(sent()).toEqual([]);
  });

  it('says when the words are the page’s, or have a suggestion among them, and not the file’s', () => {
    const { view, body } = agentTab();
    const lines = () => {
      draw();
      return body.querySelectorAll('.agent-passage-line').map((line) => line.textContent);
    };
    view.attach({ words: 'Nine kettles.', quote: 'Nine kettles.', page: 2, asOnPage: true });
    expect(lines()).toEqual(['Page 2', 'As on the PDF page; the file’s text can differ.']);
    view.attach({ ...PASSAGE, words: 'Nine kettles boiled.', shown: 'Nine kettles boiled.' });
    expect(lines()).toEqual([
      'sections/introduction.tex, line 4',
      'A suggestion among these words is not accepted yet.',
    ]);
  });

  it('with nobody signed in it is there with the way to sign in, and in the box once somebody has', () => {
    const missing = { why: 'signedOut' as const, text: 'No agent is set up yet.' };
    const { view, part, button } = agentTab(state({ missing }));
    view.attach(PASSAGE);
    draw();
    expect(part('agent-foot').classList.contains('hidden')).toBe(false);
    expect(part('agent-missing').children).toContain(part('agent-attached'));
    expect(part('agent-composer').classList.contains('hidden')).toBe(true);
    expect(button('Set up an agent')).toBeDefined();

    view.setState(state());
    draw();
    expect(part('agent-composer').children[0]).toBe(part('agent-attached'));
    expect(part('agent-passage-words').textContent).toBe(PASSAGE.words);
  });

  describe('KF-D184 with nobody signed in, a question typed beside the words is out of sight, and lost when the app quits', () => {
    const missing = {
      why: 'signedOut' as const,
      text: 'No agent is set up yet.',
      how: 'Sign in to one in the Agent tab.',
    };
    const picture = { sha256: 'a'.repeat(64), kind: 'png' as const, name: 'kettle.png' };
    const kept = (calls: unknown[][]) =>
      calls.filter(([name]) => name === 'keepUnsent').at(-1)?.[1];

    it('original: it is there in full, with where it is kept and what to do, and in the box once an agent is set up', () => {
      const { view, part, button, calls, sent } = agentTab(state({ missing }));
      view.attach(PASSAGE, 'Why three minutes?\nAnd not four?', [picture]);
      draw();
      const said = part('agent-missing').textContent;
      expect(said).toContain('Your message, not sent yet');
      expect(part('agent-kept-words').textContent).toBe('Why three minutes?\nAnd not four?');
      expect(said).toContain(
        'It is kept here, also when you quit PalimTeX. Set up an agent: then it is in the message box here, ready to send.',
      );
      expect(part('agent-kept').querySelectorAll('.palimtex-picture')).toHaveLength(1);
      expect(button('Set up an agent')).toBeDefined();
      expect(kept(calls)).toEqual({
        text: 'Why three minutes?\nAnd not four?',
        passage: PASSAGE,
        pictures: [picture],
      });

      view.setState(state());
      draw();
      expect(part('agent-composer').classList.contains('hidden')).toBe(false);
      expect(part('agent-input').value).toBe('Why three minutes?\nAnd not four?');
      part('agent-composer').dispatch('submit');
      expect(sent()).toHaveLength(1);
      expect(sent()[0]!.slice(1)).toEqual([
        ...['Why three minutes?\nAnd not four?', expect.anything(), PASSAGE, [picture]],
      ]);
      // Sent is not kept any more.
      expect(calls.at(-2)).toEqual(['keepUnsent', undefined]);
    });

    it('v1: the app started again, it is there as it was: shown while nobody is signed in, else in the box', () => {
      const unsent = { text: 'Why three minutes?', passage: PASSAGE, pictures: [picture] };
      const signedOut = agentTab(state({ missing, unsent }));
      // The conversation, not the page to sign in on, though nothing was said yet.
      expect(signedOut.part('agent-foot').classList.contains('hidden')).toBe(false);
      expect(signedOut.part('agent-kept-words').textContent).toBe('Why three minutes?');
      expect(signedOut.part('agent-passage-words').textContent).toBe(PASSAGE.words);
      expect(signedOut.sent()).toEqual([]);

      const { view, part, sent } = agentTab(state({ unsent }));
      expect(part('agent-input').value).toBe('Why three minutes?');
      // Later states say what was kept when this one started: the box is the person's by then.
      part('agent-input').value = 'Why four?';
      view.setState(state({ unsent }));
      draw();
      expect(part('agent-input').value).toBe('Why four?');
      part('agent-composer').dispatch('submit');
      expect(sent()[0]!.slice(1)).toEqual(['Why four?', expect.anything(), PASSAGE, [picture]]);
    });

    it('v2: Ask as the tab is opened for the first time adds to what was kept, and writes nothing over it before', () => {
      const { view, part, calls } = agentTab(null);
      view.attach(PASSAGE, 'And these kettles?');
      draw();
      expect(kept(calls)).toBeUndefined();
      const older = { ...PASSAGE, words: 'Older words.' };
      view.setState(state({ missing, unsent: { text: 'Who boiled them?', passage: older } }));
      draw();
      expect(part('agent-kept-words').textContent).toBe('Who boiled them?\nAnd these kettles?');
      // The words asked about last are what it is about.
      expect(part('agent-passage-words').textContent).toBe(PASSAGE.words);
      expect(kept(calls)).toEqual({
        text: 'Who boiled them?\nAnd these kettles?',
        passage: PASSAGE,
      });
    });

    it('v3: every letter typed is kept; Remove throws the message away, and the words with their own', () => {
      const { view, part, calls } = agentTab();
      part('agent-input').value = 'Why';
      part('agent-input').dispatch('input');
      expect(kept(calls)).toEqual({ text: 'Why' });
      // Signed out meanwhile.
      view.attach(PASSAGE);
      view.setState(state({ missing }));
      draw();
      const removeIn = (name: string) =>
        [...part(name).querySelectorAll('.button')].find((b) => b.textContent === 'Remove')!;
      removeIn('agent-kept').click();
      draw();
      expect(kept(calls)).toEqual({ text: '', passage: PASSAGE });
      expect(part('agent-missing').querySelector('.agent-kept')).toBeNull();
      removeIn('agent-attached').click();
      draw();
      expect(calls.at(-1)).toEqual(['keepUnsent', undefined]);
      // Nothing is left to read here: signing in is.
      expect(part('agent-foot').classList.contains('hidden')).toBe(true);
    });

    it('v4: an agent that cannot be used now is no reason to set one up', () => {
      const { view, part } = agentTab(state({ missing: { why: 'locked', text: 'Not opened.' } }));
      view.attach(PASSAGE, 'Why three minutes?');
      draw();
      expect(part('agent-kept').textContent).toContain(
        'Once the agent can take it, it is in the message box here, ready to send.',
      );
    });
  });

  it('stands over the question in the conversation, and is named with one that waits', () => {
    const at = '2026-12-25T09:01:00.000Z';
    const text = 'Explain this';
    const { body } = agentTab(
      state({
        items: [{ id: 'm', at, kind: 'person', text, passage: PASSAGE }],
        waiting: [{ id: 'w', text, passage: PASSAGE }],
        running: true,
      }),
    );
    expect(body.querySelector('.agent-person')!.textContent).toBe(
      'IntroductionTwelve kettles boiled in 3 minutes.sections/introduction.tex, line 4Explain this',
    );
    expect(body.querySelector('.agent-waiting-text')!.textContent).toBe(
      'Next: Explain this “Twelve kettles boiled in 3 minutes.”',
    );
  });
});

describe('a passage as the agent gets it', () => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ask-')));
  let count = 0;
  let paper: string;
  let pi: ScriptedPi;
  let service: AgentService;
  const open = (more: Partial<AgentServiceOptions> = {}) => {
    const dataDir = `${paper}-data`;
    return testService({ folder: paper, dataDir, loadEngine: () => pi.engine() }, more);
  };

  beforeEach(() => {
    paper = copyPaper(path.join(temp, `paper-${++count}`), { reviewed: true });
    pi = scriptedPi({ dataDir: `${paper}-data` });
    service = open();
  });
  afterEach(() => service.dispose());
  afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

  /** What the last request asked the model. */
  const asked = () => {
    type Content = string | { text?: string }[];
    const { messages } = JSON.parse(pi.requests.at(-1)!) as {
      messages: { role: string; content: Content }[];
    };
    const { content } = messages.filter(({ role }) => role === 'user').at(-1)!;
    return typeof content === 'string' ? content : content.map(({ text }) => text).join('');
  };
  const given = (prompt: string) =>
    JSON.parse(/<passage>\n(.*)\n<\/passage>/.exec(prompt)![1]!) as Record<string, unknown>;

  it('goes with the question, in the form of a comment’s, and is answered in the chat', async () => {
    pi.say(fauxAssistantMessage('It says how long twelve kettles take.'));
    service.send('Explain this', { file: 'main.tex', view: 'Document' }, PASSAGE);
    expect(await settled(service)).toMatchObject([
      { kind: 'person', text: 'Explain this', passage: PASSAGE },
      { kind: 'agent', text: 'It says how long twelve kettles take.' },
    ]);
    expect(pi.requests).toHaveLength(1);
    expect(asked()).toMatch(/^Explain this\n\n<passage>/);
    expect(given(asked())).toEqual({
      file: 'sections/introduction.tex',
      line: 4,
      section: 'Introduction',
      quote: PASSAGE.quote,
    });
    // What each question there is to pick asks for.
    for (const question of PASSAGE_QUESTIONS) expect(pi.requests[0]).toContain(`- ${question}: `);
    expect((await service.state()).conversation.title).toBe(
      'Explain this “Twelve kettles boiled in 3 minutes.”',
    );
  });

  it('is told what is cut, and that the file as read is not the one the person sees', async () => {
    pi.say(fauxAssistantMessage('Yes.'));
    service.send('Is this right?', undefined, { ...PASSAGE, cut: true, unsaved: true });
    await settled(service);
    expect(given(asked())).toMatchObject({
      cut: expect.stringContaining('only the beginning') as string,
      unsaved: expect.stringContaining('not saved') as string,
    });
  });

  it('is told whether the file is saved as it is when the question goes out, not as when it was asked', async () => {
    let answer: (passage: AgentPassage) => void = () => undefined;
    const looked: AgentPassage[] = [];
    service.dispose();
    service = open({
      passageNow: (passage) => (looked.push(passage), new Promise((resolve) => (answer = resolve))),
    });
    const waiting = async () => (await service.state()).waiting.map(({ text }) => text);

    // Taken back while its file is being saved: it stays under Next until then, and is not sent.
    service.send('Explain this', undefined, { ...PASSAGE, unsaved: true });
    await expect.poll(() => looked).toHaveLength(1);
    expect(await waiting()).toEqual(['Explain this']);
    service.takeBack((await service.state()).waiting[0]!.id);
    answer(PASSAGE);
    expect(await settled(service)).toEqual([]);

    pi.say(fauxAssistantMessage('Yes.'), fauxAssistantMessage('Still yes.'));
    service.send('Is this right?', undefined, { ...PASSAGE, unsaved: true });
    await expect.poll(() => looked).toHaveLength(2);
    answer(PASSAGE);
    const [saved] = await settled(service);
    expect((saved as { passage?: AgentPassage }).passage).toEqual(PASSAGE);
    expect(given(asked())).not.toHaveProperty('unsaved');

    service.send('And now?', undefined, PASSAGE);
    await expect.poll(() => looked).toHaveLength(3);
    answer({ ...PASSAGE, unsaved: true });
    expect((await settled(service)).at(-2)).toMatchObject({ passage: { unsaved: true } });
    expect(given(asked())).toHaveProperty('unsaved');
    expect(pi.requests).toHaveLength(2);
  });

  it('gets what the person sees where the file says something else, and is told which is which', async () => {
    pi.say(fauxAssistantMessage('Nine, once accepted.'), fauxAssistantMessage('Nine.'));
    const shown = 'Nine kettles boiled in 3 minutes.';
    service.send('Is this right?', undefined, { ...PASSAGE, words: shown, shown });
    await settled(service);
    expect(given(asked())).toMatchObject({
      quote: PASSAGE.quote,
      shown,
      suggestion: expect.stringMatching(
        /shown is what the person sees.*not accepted yet/,
      ) as string,
    });

    service.send('And this?', undefined, { ...PASSAGE, quote: shown, page: 2, asOnPage: true });
    await settled(service);
    const onPage = given(asked());
    expect(onPage).toMatchObject({
      quote: shown,
      on_page: expect.stringContaining('The file can say something else there') as string,
    });
    expect(onPage).not.toHaveProperty('shown');
  });

  it('waits with its question over a restart', async () => {
    pi = scriptedPi({ dataDir: `${paper}-data`, signedIn: false });
    service.dispose();
    service = open();
    service.send('Question this', undefined, PASSAGE);
    await expect.poll(async () => (await service.state()).running).toBe(false);
    expect((await service.state()).waiting).toMatchObject([{ text: 'Question this' }]);
    service.dispose();

    pi = scriptedPi({ dataDir: `${paper}-data` });
    pi.say(fauxAssistantMessage('How were they measured?'));
    service = open();
    service.sendWaiting();
    expect(await settled(service)).toMatchObject([
      { kind: 'person', text: 'Question this', passage: PASSAGE },
      { kind: 'agent' },
    ]);
    expect(given(asked())).toMatchObject({ quote: PASSAGE.quote });
  });

  it('KF-D184 v5: what is in the message box and not sent outlives the app, its pictures too', async () => {
    const [kept, left] = [2, 3].map((width) => {
      const answer = service.addPicture(makePng({ width, height: 2 }).toString('base64'));
      if (!('picture' in answer)) throw new Error(answer.refused);
      return answer.picture;
    });
    const unsent = { text: 'Why three minutes?', passage: PASSAGE, pictures: [kept!] };
    service.keepUnsent(unsent);
    service.dispose();
    // Added two days ago, by their files.
    const folder = path.join(`${paper}-data`, 'pictures');
    const then = new Date(Date.now() - 48 * 3600 * 1000);
    for (const name of fs.readdirSync(folder)) fs.utimesSync(path.join(folder, name), then, then);

    service = open();
    expect((await service.state()).unsent).toEqual(unsent);
    expect(service.picture(kept!)).toBeDefined();
    expect(service.picture(left!)).toBeUndefined();
    expect((await service.state()).items).toEqual([]);
    service.keepUnsent();
    service.dispose();

    service = open();
    expect((await service.state()).unsent).toBeUndefined();
    // What cannot be read is nothing kept.
    fs.writeFileSync(path.join(`${paper}-data`, 'unsent.json'), '{"text":');
    service.dispose();
    service = open();
    expect((await service.state()).unsent).toBeUndefined();
  });

  it('a change asked for next in the chat arrives as a suggestion', async () => {
    const file = 'sections/introduction.tex';
    const text = fs.readFileSync(path.join(paper, file), 'utf8');
    const original = /[A-Z][a-z]+ [a-z]+ [a-z]+/.exec(text)![0];
    const edit = { file, original, replacement: `Now, ${original}`, reason: 'As asked.' };
    pi.say(
      fauxAssistantMessage('It could begin with “Now”.'),
      fauxAssistantMessage([fauxToolCall('suggest_edits', { summary: 'Now', edits: [edit] })], {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage('Suggested.'),
    );
    service.send('Question this', undefined, { ...PASSAGE, quote: original });
    await settled(service);
    service.send('Do that, please.');
    expect((await settled(service)).at(-2)).toMatchObject({ tool: 'suggest_edits', state: 'done' });
    expect(fs.readFileSync(path.join(paper, file), 'utf8')).toBe(text);
  });
});

describe('a passage as it is attached', () => {
  const root = path.join(path.sep, 'papers', 'kettles');

  it('is whole up to a limit, then cut at a word and said to be', () => {
    const paragraphs = 'Kettles boil.\n\nPots do too.';
    expect(attachedPassage(root, root, { words: paragraphs, quote: paragraphs })).toEqual({
      words: 'Kettles boil. Pots do too.',
      quote: paragraphs,
    });
    const long = 'kettle '.repeat(PASSAGE_LIMIT);
    const cut = attachedPassage(root, root, { words: long, quote: long });
    expect(cut.cut).toBe(true);
    expect(cut.quote.length).toBeLessThanOrEqual(PASSAGE_LIMIT);
    expect(cut.quote.length).toBeGreaterThan(PASSAGE_LIMIT - 8);
    expect(cut.quote.endsWith('kettle')).toBe(true);
    expect(cut.words.length).toBeLessThanOrEqual(300);
    // Text without spaces, as Chinese is written.
    const unspaced = attachedPassage(root, root, {
      words: '水',
      quote: `水 ${'水'.repeat(PASSAGE_LIMIT)}`,
    });
    expect(unspaced.quote).toHaveLength(PASSAGE_LIMIT);
    // What is shown of a suggestion counts too.
    const suggested = attachedPassage(root, root, { words: long, quote: 'Kettles.', shown: long });
    expect(suggested).toMatchObject({ quote: 'Kettles.', cut: true });
    expect(suggested.shown!.length).toBeLessThanOrEqual(PASSAGE_LIMIT);
  });

  it('names its file from the folder the agent works in, and none outside it', () => {
    const passage = { words: 'Kettles.', quote: 'Kettles.', file: 'main.tex', line: 2 };
    expect(attachedPassage(root, path.join(root, 'supplement'), passage)).toMatchObject({
      file: 'supplement/main.tex',
      line: 2,
    });
    const elsewhere = attachedPassage(root, path.join(path.sep, 'papers', 'pots'), passage);
    expect(elsewhere).toEqual({ words: 'Kettles.', quote: 'Kettles.' });
  });
});
