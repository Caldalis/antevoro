// 网页正文（D76）：不引依赖，够给模型读就行。去掉脚本、样式、导航之类，标题与列表保留成 markdown 的样子，pre 原样，链接另列。

export interface PageText { title: string | null; description: string | null; text: string; links: Array<{ text: string; url: string }> }

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', zwj: '', zwnj: '', shy: '',
  copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', middot: '·', bull: '•', times: '×', divide: '÷', deg: '°', plusmn: '±', para: '¶', sect: '§',
  yen: '¥', euro: '€', pound: '£', cent: '¢', larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔', hArr: '⇔', rArr: '⇒',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? m;
  });
}

// 字符集：响应头优先，其次页面开头的 meta，默认 utf-8（国内不少站点还是 gbk）
export function decodeBody(body: Buffer, contentType: string): string {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  const fromMeta = fromHeader ? undefined : /<meta[^>]+charset=["']?([\w-]+)/i.exec(body.subarray(0, 4096).toString('latin1'))?.[1];
  try { return new TextDecoder((fromHeader ?? fromMeta ?? 'utf-8').toLowerCase()).decode(body); } catch { return new TextDecoder('utf-8').decode(body); }
}

const clean = (s: string): string => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const visibleLength = (h: string): number => h.replace(/<[^>]+>/g, '').replace(/\s+/g, '').length;

function meta(html: string, name: string): string | null {
  const tag = new RegExp(`<meta\\b[^>]*(?:name|property)\\s*=\\s*["']${name}["'][^>]*>`, 'i').exec(html)?.[0];
  if (!tag) return null;
  const c = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  const v = c ? clean(c[1] ?? c[2] ?? '') : '';
  return v || null;
}

const MAX_HTML_CHARS = 5 * 1024 * 1024;
const DROP = ['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'canvas', 'object', 'select', 'button'];
const BLOCK = 'p|div|section|article|main|header|footer|nav|aside|ul|ol|dl|dt|dd|table|thead|tbody|tfoot|tr|blockquote|figure|figcaption|form|fieldset|details|summary|address|hr|center|caption';

const isHtmlBoundary = (ch: string | undefined): boolean =>
  ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

function findCloseTag(lower: string, tag: string, from: number): { start: number; end: number } | null {
  const needle = `</${tag}`;
  let pos = from;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx < 0) return null;
    let p = idx + needle.length;
    while (p < lower.length && (lower[p] === ' ' || lower[p] === '\t' || lower[p] === '\n' || lower[p] === '\r')) p++;
    if (lower[p] === '>') return { start: idx, end: p + 1 };
    pos = idx + needle.length;
  }
  return null;
}

function stripComments(s: string): string {
  let pos = 0;
  let out = '';
  while (pos < s.length) {
    const start = s.indexOf('<!--', pos);
    if (start < 0) { out += s.slice(pos); break; }
    const end = s.indexOf('-->', start + 4);
    if (end < 0) { out += s.slice(pos); break; }
    out += s.slice(pos, start) + ' ';
    pos = end + 3;
  }
  return out;
}

// 线性替换某类标签块，避免未闭合标签在正则下退化为 O(N^2)
function replaceTagBlocks(s: string, tag: string, replacer: (attrs: string, inner: string) => string): string {
  const lower = s.toLowerCase();
  const open = `<${tag}`;
  let pos = 0;
  let out = '';
  let noMoreClose = false;
  while (pos < s.length) {
    const idx = lower.indexOf(open, pos);
    if (idx < 0) { out += s.slice(pos); break; }
    const after = idx + open.length;
    if (!isHtmlBoundary(lower[after])) { out += s.slice(pos, after); pos = after; continue; }
    const gt = lower.indexOf('>', after);
    if (gt < 0) { out += s.slice(pos); break; }
    if (lower[gt - 1] === '/') {
      out += s.slice(pos, idx) + replacer(s.slice(after, gt - 1), '');
      pos = gt + 1;
      continue;
    }
    if (noMoreClose) { out += s.slice(pos); break; }
    const close = findCloseTag(lower, tag, gt + 1);
    if (!close) { noMoreClose = true; out += s.slice(pos); break; }
    out += s.slice(pos, idx) + replacer(s.slice(after, gt), s.slice(gt + 1, close.start));
    pos = close.end;
  }
  return out;
}

// 正文区：article 或 main 里的字够多就只要它；否则整个 body 去掉导航、页脚、侧栏
function pickRegion(s: string): string {
  const lower = s.toLowerCase();
  let body = s;
  let bpos = 0;
  while (bpos < lower.length) {
    const idx = lower.indexOf('<body', bpos);
    if (idx < 0) break;
    if (!isHtmlBoundary(lower[idx + 5])) { bpos = idx + 5; continue; }
    const gt = lower.indexOf('>', idx + 5);
    if (gt < 0) break;
    const end = lower.lastIndexOf('</body');
    if (end > gt) body = s.slice(gt + 1, end);
    break;
  }
  const total = visibleLength(body);
  for (const tag of ['article', 'main']) {
    const open = body.search(new RegExp(`<${tag}\\b`, 'i'));
    const close = body.toLowerCase().lastIndexOf(`</${tag}`);
    if (open >= 0 && close > open) {
      const part = body.slice(open, close);
      if (visibleLength(part) >= Math.min(800, total * 0.3)) return part;
    }
  }
  let res = body;
  for (const t of ['nav', 'footer', 'aside']) res = replaceTagBlocks(res, t, () => ' ');
  return res;
}

function collectLinks(html: string, base: string): Array<{ text: string; url: string }> {
  const out = new Map<string, string>();
  const lower = html.toLowerCase();
  let pos = 0;
  while (pos < html.length && out.size < 120) {
    const idx = lower.indexOf('<a', pos);
    if (idx < 0) break;
    const after = idx + 2;
    if (!isHtmlBoundary(lower[after])) { pos = after; continue; }
    const gt = lower.indexOf('>', after);
    if (gt < 0) break;
    const close = findCloseTag(lower, 'a', gt + 1);
    if (!close) break;
    const attrs = html.slice(after, gt);
    const hm = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    pos = close.end;
    if (!hm) continue;
    const href = decodeEntities(hm[1] ?? hm[2] ?? hm[3] ?? '').trim();
    if (!href || href.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(href)) continue;
    let url: string;
    try { url = new URL(href, base).toString(); } catch { continue; }
    if (!/^https?:/i.test(url) || out.has(url)) continue;
    out.set(url, clean(html.slice(gt + 1, close.start)).slice(0, 120));
  }
  return [...out].map(([url, text]) => ({ text, url }));
}

export function htmlToText(html: string, pageUrl: string): PageText {
  let s = stripComments(html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html);
  const titleMatch = (() => {
    let found = '';
    replaceTagBlocks(s, 'title', (_a, inner) => { if (!found) found = clean(inner); return ''; });
    return found;
  })();
  const title = titleMatch || meta(s, 'og:title');
  const description = meta(s, 'description') ?? meta(s, 'og:description');
  const baseHref = /<base\b[^>]*href\s*=\s*["']([^"']+)["']/i.exec(s)?.[1];
  let base = pageUrl;
  try { if (baseHref) base = new URL(baseHref, pageUrl).toString(); } catch { /* 用页面地址 */ }
  s = replaceTagBlocks(s, 'head', () => ' ');
  for (const t of DROP) s = replaceTagBlocks(s, t, () => ' ');
  const region = pickRegion(s);
  const links = collectLinks(region, base);
  const pres: string[] = [];
  let r = replaceTagBlocks(region, 'pre', (_a, inner) => {
    pres.push(decodeEntities(inner.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/^\n+|\s+$/g, ''));
    return `\n\u0000${pres.length - 1}\u0000\n`;
  });
  r = r.replace(/<br\s*\/?>/gi, '\n')
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, n: string) => `\n\n${'#'.repeat(Math.min(Number(n), 3))} `)
    .replace(/<\/h[1-6]\s*>/gi, '\n\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(new RegExp(`<\\/?(?:${BLOCK})\\b[^>]*>`, 'gi'), '\n')
    .replace(/<t[dh]\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  r = decodeEntities(r).split('\n')
    .map((l) => l.replace(/[ \t\f\v 　]+/g, ' ').trim())
    .map((l) => (/^[|\-\s]+$/.test(l) ? '' : l.replace(/^\|\s*/, '')))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim()
    .replace(/\u0000(\d+)\u0000/g, (_m, i: string) => `\`\`\`\n${pres[Number(i)]}\n\`\`\``);
  return { title: title || null, description, text: r, links };
}
