import { Fragment, useState, type ReactNode } from 'react';
import { cx } from './format.ts';
import { useT } from './i18n/index.ts';
import { IconCheck, IconCopy } from './icons.tsx';

// 轻量只读 Markdown 渲染器：纯 React 节点构造，无外部依赖、无 dangerouslySetInnerHTML。

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>()]+)/g;

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  INLINE_RE.lastIndex = 0;
  while ((m = INLINE_RE.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const token = m[0];
    if (token.startsWith('`')) {
      out.push(<code key={m.index} className="rounded bg-fill px-1.5 py-0.5 font-mono text-[0.85em] text-ink">{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**')) {
      out.push(<strong key={m.index} className="font-semibold text-ink">{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('[')) {
      const split = token.indexOf('](');
      const label = token.slice(1, split);
      const url = token.slice(split + 2, -1);
      out.push(<a key={m.index} href={url} target="_blank" rel="noreferrer" className="text-ink underline decoration-line-strong underline-offset-[3px] transition-colors hover:decoration-ink">{label}</a>);
    } else {
      const clean = token.replace(/[.,;!?。，；！？）)]+$/, '');
      const trail = token.slice(clean.length);
      out.push(<a key={m.index} href={clean} target="_blank" rel="noreferrer" className="break-all text-ink underline decoration-line-strong underline-offset-[3px] transition-colors hover:decoration-ink">{clean}</a>);
      if (trail) out.push(trail);
    }
    last = m.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const c = useT().common;
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600); });
  };
  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-line bg-paper/75">
      <div className="flex items-center justify-between border-b border-line/70 px-3 py-1.5 text-2xs text-mute">
        <span className="font-mono">{lang || c.code}</span>
        <button type="button" onClick={copy} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-mute transition-colors hover:bg-hover hover:text-ink">
          {copied ? <><IconCheck size={12} className="text-ok" />{c.copied}</> : <><IconCopy size={12} />{c.copy}</>}
        </button>
      </div>
      <pre className="selectable overflow-x-auto px-3.5 py-2.5 font-mono text-xs leading-relaxed text-ink">{code}</pre>
    </div>
  );
}

type Block =
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'hr' }
  | { kind: 'p'; lines: string[] };

function parse(src: string): Block[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    const fence = line.match(/^```([\w-]*)\s*$/);
    if (fence) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) { buf.push(lines[i]!); i++; }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', lang: fence[1] ?? '', code: buf.join('\n') });
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) { blocks.push({ kind: 'hr' }); i++; continue; }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) { blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.trim() }); i++; continue; }
    if (line.startsWith('>')) {
      const buf: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('>')) { buf.push(lines[i]!.replace(/^>\s?/, '')); i++; }
      blocks.push({ kind: 'quote', lines: buf });
      continue;
    }
    if (/^\s*[-*•·]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•·]\s+/.test(lines[i]!)) { items.push(lines[i]!.replace(/^\s*[-*•·]\s+/, '')); i++; }
      blocks.push({ kind: 'ul', items });
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) { items.push(lines[i]!.replace(/^\s*\d+\.\s+/, '')); i++; }
      blocks.push({ kind: 'ol', items });
      continue;
    }
    const buf: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(```|#{1,3}\s|>|\s*[-*•·]\s+|\s*\d+\.\s+|(-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i]!)) {
      buf.push(lines[i]!);
      i++;
    }
    if (buf.length) blocks.push({ kind: 'p', lines: buf });
  }
  return blocks;
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = parse(text);
  return (
    <div className={cx('selectable space-y-2.5 text-base leading-relaxed text-ink-soft', className)}>
      {blocks.map((b, k) => {
        if (b.kind === 'code') return <CodeBlock key={k} lang={b.lang} code={b.code} />;
        if (b.kind === 'hr') return <hr key={k} className="my-3 border-line" />;
        if (b.kind === 'heading') {
          const cls = b.level === 1 ? 'pt-1 text-md font-semibold text-ink' : b.level === 2 ? 'pt-1 text-base font-semibold text-ink' : 'text-sm font-semibold text-ink';
          return <div key={k} className={cls}>{renderInline(b.text)}</div>;
        }
        if (b.kind === 'quote') {
          return (
            <blockquote key={k} className="border-l-2 border-line-strong pl-3.5 text-sm text-mute">
              {b.lines.map((l, j) => <div key={j}>{renderInline(l)}</div>)}
            </blockquote>
          );
        }
        if (b.kind === 'ul') {
          return (
            <ul key={k} className="list-disc space-y-1 pl-5 marker:text-faint">
              {b.items.map((it, j) => <li key={j} className="break-words">{renderInline(it)}</li>)}
            </ul>
          );
        }
        if (b.kind === 'ol') {
          return (
            <ol key={k} className="list-decimal space-y-1 pl-5 marker:text-mute">
              {b.items.map((it, j) => <li key={j} className="break-words">{renderInline(it)}</li>)}
            </ol>
          );
        }
        return (
          <p key={k} className="break-words">
            {b.lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{renderInline(l)}</Fragment>)}
          </p>
        );
      })}
    </div>
  );
}
