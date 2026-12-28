// TOML 的读与就地改（config.toml、codex/config.toml）。整套语法都认，日期时间按原文给字符串；
// 手写的配置宽着读：重复的表合并、重复的键后写的算，不因此让 daemon 起不来。
export type TomlValue = string | number | boolean | TomlValue[] | { [k: string]: TomlValue };
export type TomlTable = Record<string, TomlValue>;

export const isTable = (v: TomlValue | undefined): v is TomlTable => !!v && typeof v === 'object' && !Array.isArray(v);

export function parseToml(text: string): TomlTable {
  const root: TomlTable = {};
  let table = root;
  for (const e of scan(text)) {
    if (e.kind === 'pair') assign(table, e.key, e.value);
    else table = open(root, e.table, e.kind === 'tables');
  }
  return root;
}

// 就地改一个值，null 是删掉：只动那一个值，注释、缩进、别的键原样。原来写成表头、点号键还是内联表就照着来，不另起一份重复的表
export function setToml(text: string, table: string[], key: string, value: TomlValue | null): string {
  const all = scan(text);
  const full = (e: Entry): string[] => [...e.table, ...e.key];
  const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
  const under = (a: string[], base: string[]): boolean => same(a.slice(0, base.length), base);
  const splice = ([from, to]: [number, number], s: string): string => text.slice(0, from) + s + text.slice(to);

  const hit = all.findLast((e) => e.kind === 'pair' && same(full(e), [...table, key]));
  if (hit) return value === null ? splice(hit.line, '') : splice(hit.span, literal(value));

  const inline = all.findLast((e) => e.kind === 'pair' && isTable(e.value) && under(table, full(e)));
  if (inline) {
    const next = structuredClone(inline.value) as TomlTable;
    const owner = open(next, table.slice(full(inline).length));
    if (value !== null) put(owner, key, value);
    else if (Object.hasOwn(owner, key)) delete owner[key];
    else return text;
    return splice(inline.span, literal(next));
  }
  if (value === null) return text;

  const insert = (at: number, line: string): string => splice([at, at], `${at && text[at - 1] !== '\n' ? '\n' : ''}${line}\n`);
  const head = all.findLastIndex((e) => e.kind === 'table' && same(e.table, table));
  if (head >= 0 || !table.length) {
    // 跟在这一节最后一个键后面：节尾的注释多半是下一节的说明，不插到它们后面
    const next = all.findIndex((e, i) => i > head && e.kind !== 'pair');
    return insert(all[(next < 0 ? all.length : next) - 1]?.line[1] ?? 0, `${keyText(key)} = ${literal(value)}`);
  }
  const dotted = all.findLast((e) => e.kind === 'pair' && e.table.length < table.length && full(e).length > table.length && under(full(e), table));
  if (dotted) return insert(dotted.line[1], `${[...table.slice(dotted.table.length), key].map(keyText).join('.')} = ${literal(value)}`);
  const body = text.trimEnd();
  return `${body}${body ? '\n\n' : ''}[${table.map(keyText).join('.')}]\n${keyText(key)} = ${literal(value)}\n`;
}

const keyText = (k: string): string => (/^[\w-]+$/.test(k) ? k : JSON.stringify(k));

export function literal(v: TomlValue): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) >= 10_000 ? String(v).replace(/\B(?=(\d{3})+(?!\d))/g, '_') : String(v);
  if (typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.map(literal).join(', ')}]`;
  const items = Object.entries(v).map(([k, x]) => `${keyText(k)} = ${literal(x)}`);
  return items.length ? `{ ${items.join(', ')} }` : '{}';
}

// 直接赋值遇到 __proto__ 会改到原型上
const put = (t: TomlTable, k: string, value: TomlValue): void => { Object.defineProperty(t, k, { value, writable: true, enumerable: true, configurable: true }); };
const assign = (t: TomlTable, key: string[], value: TomlValue): void => put(open(t, key.slice(0, -1)), key.at(-1)!, value);

// 走到那张表，路上缺的建出来；数组表走最后一个元素，push 是再添一个
function open(root: TomlTable, path: string[], push = false): TomlTable {
  let t = root;
  path.forEach((k, i) => {
    const cur = Object.hasOwn(t, k) ? t[k] : undefined;
    const last = Array.isArray(cur) ? cur.at(-1) : cur;
    if (!(push && i === path.length - 1) && isTable(last)) { t = last; return; }
    const next: TomlTable = {};
    if (!push || i < path.length - 1) put(t, k, next);
    else if (Array.isArray(cur)) cur.push(next);
    else put(t, k, [next]);
    t = next;
  });
  return t;
}

// 一条语句：[x]、[[x]] 或 x = y。偏移相对全文
interface Entry {
  kind: 'table' | 'tables' | 'pair';
  table: string[]; key: string[]; value: TomlValue;
  line: [number, number];   // 占的整行，含末尾换行
  span: [number, number];   // 值的起止
}

const SPACE = /[^\S\n]*/y;                   // 一行之内的空白
const BLANK = /(?:\s+|#[^\n]*)*/y;           // 空白、换行、注释
const BARE = /[^\n=.#"'[\]{},]+/y;           // 裸键，比标准宽：中文也行
const STAMP = /\d{4}-\d\d-\d\d(?:[Tt ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:[Zz]|[+-]\d\d:\d\d)?)?|\d\d:\d\d(?::\d\d(?:\.\d+)?)?/y;
const WORD = /[^\s,\]}#]*/y;
const ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\', '/': '/' };

function scan(text: string): Entry[] {
  let i = 0;
  const fail: (at: number, why: string) => never = (at, why) => {
    throw new Error(`toml: 第 ${text.slice(0, at).split('\n').length} 行${why}：${text.slice(at).split('\n', 1)[0]!.trim().slice(0, 60)}`);
  };
  const take = (re: RegExp): string => { re.lastIndex = i; const m = re.exec(text); if (m) i = re.lastIndex; return m?.[0] ?? ''; };

  const unescape = (s: string, at: number): string => s.replace(/\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{8})|x([\da-fA-F]{2})|[^\S\n]*\n\s*|([^]))/g, (m, u4, u8, x2, c) => {
    const hex = u4 ?? u8 ?? x2;
    const code = hex ? parseInt(hex, 16) : 0;
    if (hex && code <= 0x10ffff) return String.fromCodePoint(code);
    if (!hex && c === undefined) return '';   // 行尾的反斜杠：接着下一行
    return ESCAPES[c] ?? fail(at, `有不认识的转义 ${m}`);
  });
  const quoted = (): string => {
    const at = i;
    const basic = text[i] === '"';
    const s = take(basic ? /"(?:[^"\\\n]|\\.)*"/y : /'[^'\n]*'/y);
    if (!s) fail(at, '引号没有收尾');
    return basic ? unescape(s.slice(1, -1), at) : s.slice(1, -1);
  };
  const block = (): string => {
    const at = i;
    const basic = text[i] === '"';
    const s = take(basic ? /"""(?:[^"\\]|\\[^]|"(?!""))*"{3,5}/y : /'''(?:[^']|'(?!''))*'{3,5}/y);
    if (!s) fail(at, '引号没有收尾');
    const body = s.slice(3, -3).replace(/^\r?\n/, '');
    return basic ? unescape(body, at) : body;
  };
  // 点号隔开的键；写得不对给空数组
  const path = (): string[] => {
    const out: string[] = [];
    for (;;) {
      take(SPACE);
      const q = text[i] === '"' || text[i] === "'";
      const part = q ? quoted() : take(BARE).trim();
      if (!q && !part) return [];
      out.push(part); take(SPACE);
      if (text[i] !== '.') return out;
      i++;
    }
  };
  const pair = (): { key: string[]; value: TomlValue; span: [number, number] } => {
    const at = i;
    const key = path();
    if (!key.length || text[i] !== '=') fail(at, '不是 key = value');
    i++; take(SPACE);
    const from = i;
    return { key, value: value(), span: [from, i] };
  };
  // 逗号隔开的一串，读到配对的括号为止
  const list = (end: string, item: () => void): void => {
    const at = i++;
    for (take(BLANK); text[i] !== end; take(BLANK)) {
      if (i >= text.length) fail(at, '括号没有收尾');
      item(); take(BLANK);
      if (text[i] === ',') i++;
      else if (i < text.length && text[i] !== end) fail(i, '少了逗号或括号');
    }
    i++;
  };
  const value = (): TomlValue => {
    const at = i;
    const c = text[i];
    if (c === '"' || c === "'") return text.startsWith(c.repeat(3), i) ? block() : quoted();
    if (c === '[') { const out: TomlValue[] = []; list(']', () => out.push(value())); return out; }
    if (c === '{') { const out: TomlTable = {}; list('}', () => { const p = pair(); assign(out, p.key, p.value); }); return out; }
    const stamp = take(STAMP);
    if (stamp) return stamp;
    const word = take(WORD).replace(/_/g, '');
    if (word === 'true' || word === 'false') return word === 'true';
    if (/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$|^0(x[\da-fA-F]+|o[0-7]+|b[01]+)$/.test(word)) return Number(word);
    if (/^[+-]?(inf|nan)$/.test(word)) return word.endsWith('nan') ? NaN : word[0] === '-' ? -Infinity : Infinity;
    return fail(at, '无法解析的值');
  };

  const out: Entry[] = [];
  let table: string[] = [];
  for (take(BLANK); i < text.length; take(BLANK)) {
    const at = i;
    let entry: Omit<Entry, 'line'>;
    if (text[i] === '[') {
      const close = text.startsWith('[[', i) ? ']]' : ']';
      i += close.length;
      table = path();
      if (!table.length || !text.startsWith(close, i)) fail(at, '不是完整的表头');
      i += close.length;
      entry = { kind: close === ']' ? 'table' : 'tables', table, key: [], value: {}, span: [i, i] };
    } else entry = { kind: 'pair', table, ...pair() };
    take(SPACE);
    if (i < text.length && text[i] !== '\n' && text[i] !== '#') fail(i, '多出来的内容');
    const nl = text.indexOf('\n', i);
    out.push({ ...entry, line: [text.lastIndexOf('\n', at) + 1, nl < 0 ? text.length : nl + 1] });
  }
  return out;
}
