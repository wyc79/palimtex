/**
 * VS Code `when` clauses (context key expressions) for menus and keybindings: `a && !b`,
 * `x == 'y'`, `x != y`, `x =~ /re/i`, `x in list`, `x > 3`, parentheses, `true` and `false`.
 * A key that is not set is undefined, which is false and equal to nothing.
 */

export type ContextValue = string | number | boolean | undefined | null | string[];

export type ContextLookup = (key: string) => ContextValue;

type Node =
  | { t: 'const'; v: boolean }
  | { t: 'key'; k: string }
  | { t: 'not'; e: Node }
  | { t: 'and' | 'or'; a: Node; b: Node }
  | { t: 'cmp'; op: '==' | '!=' | '<' | '<=' | '>' | '>='; k: string; v: string | number | boolean }
  | { t: 'regex'; k: string; re: RegExp }
  | { t: 'in'; k: string; list: string; negate: boolean };

type Token = { kind: 'op'; v: string } | { kind: 'str'; v: string } | { kind: 'word'; v: string };

const OPERATORS = ['&&', '||', '==', '!=', '=~', '<=', '>=', '!', '(', ')', '<', '>'];

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      const end = source.indexOf(c, i + 1);
      const stop = end < 0 ? source.length : end;
      tokens.push({ kind: 'str', v: source.slice(i + 1, stop) });
      i = stop + 1;
      continue;
    }
    // A regex literal right after `=~`.
    if (c === '/' && tokens.at(-1)?.v === '=~') {
      let j = i + 1;
      while (j < source.length && source[j] !== '/') j += source[j] === '\\' ? 2 : 1;
      let flagsEnd = j + 1;
      while (flagsEnd < source.length && /[a-z]/i.test(source[flagsEnd]!)) flagsEnd++;
      tokens.push({ kind: 'str', v: source.slice(i, flagsEnd) });
      i = flagsEnd;
      continue;
    }
    const op = OPERATORS.find((candidate) => source.startsWith(candidate, i));
    if (op) {
      tokens.push({ kind: 'op', v: op });
      i += op.length;
      continue;
    }
    let j = i;
    while (
      j < source.length &&
      !/\s/.test(source[j]!) &&
      !OPERATORS.some((o) => source.startsWith(o, j))
    )
      j++;
    tokens.push({ kind: 'word', v: source.slice(i, j) });
    i = j;
  }
  return tokens;
}

function literal(token: Token): string | number | boolean {
  if (token.kind === 'str') return token.v;
  if (token.v === 'true') return true;
  if (token.v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(token.v)) return Number(token.v);
  return token.v;
}

class Parser {
  private i = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): Node {
    const node = this.or();
    if (this.i < this.tokens.length) throw new Error(`Unexpected "${this.tokens[this.i]!.v}"`);
    return node;
  }

  private peek(): Token | undefined {
    return this.tokens[this.i];
  }

  private isOp(v: string): boolean {
    const token = this.peek();
    return token?.kind === 'op' && token.v === v;
  }

  private or(): Node {
    let node = this.and();
    while (this.isOp('||')) {
      this.i++;
      node = { t: 'or', a: node, b: this.and() };
    }
    return node;
  }

  private and(): Node {
    let node = this.unary();
    while (this.isOp('&&')) {
      this.i++;
      node = { t: 'and', a: node, b: this.unary() };
    }
    return node;
  }

  private unary(): Node {
    if (this.isOp('!')) {
      this.i++;
      return { t: 'not', e: this.unary() };
    }
    if (this.isOp('(')) {
      this.i++;
      const inner = this.or();
      if (!this.isOp(')')) throw new Error('Missing ")"');
      this.i++;
      return inner;
    }
    return this.comparison();
  }

  private comparison(): Node {
    const token = this.peek();
    if (!token || token.kind === 'op') throw new Error('Expected a context key');
    this.i++;
    if (token.kind === 'word' && (token.v === 'true' || token.v === 'false')) {
      return { t: 'const', v: token.v === 'true' };
    }
    const key = token.v;
    const next = this.peek();
    if (next?.kind === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(next.v)) {
      this.i++;
      const value = this.peek();
      if (!value) throw new Error(`Missing value after ${next.v}`);
      this.i++;
      return { t: 'cmp', op: next.v as '==', k: key, v: literal(value) };
    }
    if (next?.kind === 'op' && next.v === '=~') {
      this.i++;
      const value = this.peek();
      if (!value) throw new Error('Missing regular expression after =~');
      this.i++;
      const match = /^\/(.*)\/([a-z]*)$/i.exec(value.v);
      const re = match ? new RegExp(match[1]!, match[2]) : new RegExp(value.v);
      return { t: 'regex', k: key, re };
    }
    if (next?.kind === 'word' && next.v === 'in') {
      this.i++;
      const list = this.peek();
      if (!list) throw new Error('Missing key after in');
      this.i++;
      return { t: 'in', k: key, list: list.v, negate: false };
    }
    if (next?.kind === 'word' && next.v === 'not' && this.tokens[this.i + 1]?.v === 'in') {
      this.i += 2;
      const list = this.peek();
      if (!list) throw new Error('Missing key after not in');
      this.i++;
      return { t: 'in', k: key, list: list.v, negate: true };
    }
    return { t: 'key', k: key };
  }
}

const cache = new Map<string, Node>();

/** Parse once (cached); a clause that does not parse is false, as in VS Code. */
function compile(when: string): Node {
  let node = cache.get(when);
  if (!node) {
    try {
      node = new Parser(tokenize(when)).parse();
    } catch {
      node = { t: 'const', v: false };
    }
    cache.set(when, node);
  }
  return node;
}

function looseEquals(actual: ContextValue, expected: string | number | boolean): boolean {
  if (actual === undefined || actual === null) return false;
  if (typeof expected === 'boolean')
    return actual === expected || String(actual) === String(expected);
  return String(actual) === String(expected);
}

function evaluate(node: Node, lookup: ContextLookup): boolean {
  switch (node.t) {
    case 'const':
      return node.v;
    case 'key': {
      const value = lookup(node.k);
      return Array.isArray(value) ? true : Boolean(value);
    }
    case 'not':
      return !evaluate(node.e, lookup);
    case 'and':
      return evaluate(node.a, lookup) && evaluate(node.b, lookup);
    case 'or':
      return evaluate(node.a, lookup) || evaluate(node.b, lookup);
    case 'cmp': {
      const actual = lookup(node.k);
      if (node.op === '==') return looseEquals(actual, node.v);
      if (node.op === '!=') return !looseEquals(actual, node.v);
      const a = Number(actual);
      const b = Number(node.v);
      if (Number.isNaN(a) || Number.isNaN(b)) return false;
      if (node.op === '<') return a < b;
      if (node.op === '<=') return a <= b;
      if (node.op === '>') return a > b;
      return a >= b;
    }
    case 'regex': {
      const actual = lookup(node.k);
      return actual !== undefined && actual !== null && node.re.test(String(actual));
    }
    case 'in': {
      const actual = lookup(node.k);
      const list = lookup(node.list);
      const found = Array.isArray(list)
        ? list.includes(String(actual))
        : list !== null && list !== undefined && typeof list === 'object'
          ? String(actual) in (list as object)
          : false;
      return node.negate ? !found : found;
    }
  }
}

/** Whether `when` holds; no clause always holds. */
export function whenHolds(when: string | undefined, lookup: ContextLookup): boolean {
  if (when === undefined || when.trim() === '') return true;
  return evaluate(compile(when), lookup);
}
