// 发信的 MIME 组装与参数校验。只发纯文本；主题非 ASCII 用 RFC 2047 编码词；收件人先逐个核对再拼进头部

const ADDR = /^[^\s@,;<>()[\]\\"]+@[^\s@,;<>()[\]\\"]+\.[^\s@,;<>()[\]\\"]{2,}$/;
export const MAX_RECIPIENTS = 20;
export const MAX_SUBJECT = 300;
export const MAX_BODY = 100_000;

export type MailInput = { to: string[]; subject: string; body: string };
export type Parsed = { ok: true; mail: MailInput } | { ok: false; why: string };

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// 头部的值里不能有换行（防止头注入）；主题里的换行直接并成空格
const oneLine = (s: string, max: number): string => s.replace(/[\r\n]+/g, ' ').trim().slice(0, max);

export function parseMailInput(params: Record<string, unknown>): Parsed {
  const to = str(params.to).split(',').map((s) => s.trim()).filter(Boolean);
  if (!to.length) return { ok: false, why: '要给收件人 to（逗号分隔的邮箱地址）' };
  if (to.length > MAX_RECIPIENTS) return { ok: false, why: `收件人最多 ${MAX_RECIPIENTS} 个` };
  const bad = to.find((a) => !ADDR.test(a));
  if (bad) return { ok: false, why: `收件人地址不像邮箱：${bad.slice(0, 60)}` };
  const subject = oneLine(str(params.subject), MAX_SUBJECT);
  if (!subject) return { ok: false, why: '要给 subject' };
  const body = str(params.body);
  if (!body.trim()) return { ok: false, why: 'body 不能为空' };
  if (body.length > MAX_BODY) return { ok: false, why: `正文超过 ${MAX_BODY} 字` };
  return { ok: true, mail: { to, subject, body } };
}

const wrap76 = (b64: string): string => b64.replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
const encodeWord = (s: string): string => (/^[\x20-\x7E]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

// Gmail 的 raw：整封信 base64url。CRLF 行尾、UTF-8 正文 base64 编码
export function buildRaw(m: MailInput): string {
  const head = [
    `To: ${m.to.join(', ')}`,
    `Subject: ${encodeWord(m.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
  ].join('\r\n');
  const body = wrap76(Buffer.from(m.body, 'utf8').toString('base64'));
  return Buffer.from(`${head}\r\n\r\n${body}\r\n`, 'utf8').toString('base64url');
}
