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

const DROP = ['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'canvas', 'object', 'select', 'button'];
const BLOCK = 'p|div|section|article|main|header|footer|nav|aside|ul|ol|dl|dt|dd|table|thead|tbody|tfoot|tr|blockquote|figure|figcaption|form|fieldset|details|summary|address|hr|center|caption';

// 正文区：article 或 main 里的字够多就只要它；否则整个 body 去掉导航、页脚、侧栏
function pickRegion(s: string): string {
  const body = /<body\b[^>]*>([\s\S]*)<\/body\s*>/i.exec(s)?.[1] ?? s;
  const total = visibleLength(body);
  for (const tag of ['article', 'main']) {
    const open = body.search(new RegExp(`<${tag}\\b`, 'i'));
    const close = body.toLowerCase().lastIndexOf(`</${tag}`);
    if (open >= 0 && close > open) {
      const part = body.slice(open, close);
      if (visibleLength(part) >= Math.min(800, total * 0.3)) return part;
    }
  }
  return body.replace(/<(nav|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, ' ');
}

function collectLinks(html: string, base: string): Array<{ text: string; url: string }> {
  const out = new Map<string, string>();
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi)) {
    const href = decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!href || href.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(href)) continue;
    let url: string;
    try { url = new URL(href, base).toString(); } catch { continue; }
    if (!/^https?:/i.test(url) || out.has(url)) continue;
    out.set(url, clean(m[4] ?? '').slice(0, 120));
    if (out.size >= 120) break;
  }
  return [...out].map(([url, text]) => ({ text, url }));
}

export function htmlToText(html: string, pageUrl: string): PageText {
  let s = html.replace(/<!--[\s\S]*?-->/g, ' ');
  const title = clean(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(s)?.[1] ?? '') || meta(s, 'og:title');
  const description = meta(s, 'description') ?? meta(s, 'og:description');
  const baseHref = /<base\b[^>]*href\s*=\s*["']([^"']+)["']/i.exec(s)?.[1];
  let base = pageUrl;
  try { if (baseHref) base = new URL(baseHref, pageUrl).toString(); } catch { /* 用页面地址 */ }
  s = s.replace(/<head\b[\s\S]*?<\/head\s*>/i, ' ');
  for (const t of DROP) s = s.replace(new RegExp(`<${t}\\b[\\s\\S]*?<\\/${t}\\s*>`, 'gi'), ' ');
  const region = pickRegion(s);
  const links = collectLinks(region, base);
  const pres: string[] = [];
  let r = region.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_m, inner: string) => {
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
