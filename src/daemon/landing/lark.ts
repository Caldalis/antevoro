import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { LarkSendRecipe, LarkRecallUndo, LandResult, UndoResult } from './types.ts';

const execFileP = promisify(execFile);

// lark.send（architecture-v3 §7.3）：daemon 以 lark-cli 的机器人身份把一段文字发到用户会话列表里的某个群或某个人。
// 可撤回窗口（飞书 24 小时）内 R2，撤销即撤回；messaging 能力默认 L1：第一条消息端出来之前必过对手，用户点头就是授权（D73）。
// 校验、发送、撤回都走注入的 runner，测试里换成假的。

export const RECALL_WINDOW_MS = 24 * 3_600_000;
const TIMEOUT_MS = 60_000;

export type LarkRunner = (args: string[]) => Promise<{ ok: boolean; data: Record<string, unknown> | null; error: string | null }>;

export function larkCliRunner(): LarkRunner {
  return async (args) => {
    try {
      const { stdout } = await execFileP('lark-cli', [...args, '--json'], { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
      const r = JSON.parse(stdout) as { ok?: boolean; data?: Record<string, unknown>; error?: { message?: string } };
      return { ok: !!r.ok, data: r.data ?? null, error: r.ok ? null : r.error?.message ?? 'lark-cli 返回不 ok' };
    } catch (e) {
      const err = e as { stdout?: string; message?: string };
      try { const r = JSON.parse(err.stdout ?? '') as { error?: { message?: string } }; return { ok: false, data: null, error: r.error?.message ?? err.message ?? String(e) }; } catch { return { ok: false, data: null, error: err.message ?? String(e) }; }
    }
  };
}

// 收件人必须在用户自己的会话列表里（群）或能按 open_id 查到（人）；解析出名字给用户看
export async function validateLarkSend(run: LarkRunner, a: { chat_id?: string | null; user_id?: string | null; chat?: string | null; text?: string | null }): Promise<{ ok: true; recipe: LarkSendRecipe } | { ok: false; why: string }> {
  const text = (a.text ?? '').trim();
  if (!text) return { ok: false, why: 'text 不能为空' };
  if (text.length > 4000) return { ok: false, why: 'text 超过 4000 字' };
  const chatId = a.chat_id?.trim() || null, userId = a.user_id?.trim() || null, chatName = a.chat?.trim() || null;
  if ([chatId, userId, chatName].filter(Boolean).length !== 1) return { ok: false, why: 'chat_id、user_id、chat 三者给一个' };
  if (userId) {
    // "me"：发给用户自己（lark-cli 登录的那个人），最常见的用法，心智不用知道 open_id
    if (userId !== 'me' && !/^ou_\w+$/.test(userId)) return { ok: false, why: `user_id 要是 open_id（ou_…）或 me：${userId}` };
    const r = await run(['contact', '+get-user', '--as', 'user', ...(userId === 'me' ? [] : ['--user-id', userId])]);
    const user = r.data?.user as { name?: string; open_id?: string } | undefined;
    if (!r.ok || !user?.name) return { ok: false, why: `查不到这个人：${r.error ?? userId}` };
    const to = userId === 'me' ? user.open_id : userId;
    if (!to) return { ok: false, why: '拿不到你自己的 open_id' };
    return { ok: true, recipe: { kind: 'lark.send', to, toName: userId === 'me' ? `${user.name}（你自己）` : user.name, toKind: 'user', text } };
  }
  const list = await run(['im', '+chat-list', '--as', 'user', '--types', 'p2p,group', '--page-all']);
  if (!list.ok) return { ok: false, why: `拿不到你的会话列表：${list.error}` };
  const chats = ((list.data?.chats ?? []) as Array<{ chat_id?: string; name?: string }>);
  const hit = chatId ? chats.find((c) => c.chat_id === chatId) : chats.filter((c) => c.name === chatName);
  if (Array.isArray(hit)) {
    if (!hit.length) return { ok: false, why: `你的会话列表里没有叫「${chatName}」的群` };
    if (hit.length > 1) return { ok: false, why: `叫「${chatName}」的群有 ${hit.length} 个，用 chat_id 指明` };
    return botCanSee(run, { kind: 'lark.send', to: hit[0]!.chat_id!, toName: hit[0]!.name ?? chatName!, toKind: 'chat', text });
  }
  if (!hit) return { ok: false, why: `${chatId} 不在你的会话列表里` };
  return botCanSee(run, { kind: 'lark.send', to: chatId!, toName: hit.name ?? chatId!, toKind: 'chat', text });
}

// 发送走机器人身份（用户身份没有 send_as_user 的 scope）：群里得有机器人，不然到落地才失败
async function botCanSee(run: LarkRunner, recipe: LarkSendRecipe): Promise<{ ok: true; recipe: LarkSendRecipe } | { ok: false; why: string }> {
  const r = await run(['im', 'chats', 'get', '--as', 'bot', '--chat-id', recipe.to]);
  if (!r.ok) return { ok: false, why: `机器人不在群「${recipe.toName}」里（${r.error}）；先把 lark-cli 的机器人拉进群` };
  return { ok: true, recipe };
}

export async function landLarkSend(r: LarkSendRecipe, run: LarkRunner, idempotencyKey: string): Promise<LandResult> {
  const target = r.toKind === 'user' ? ['--user-id', r.to] : ['--chat-id', r.to];
  const res = await run(['im', '+messages-send', '--as', 'bot', ...target, '--text', r.text, '--idempotency-key', idempotencyKey.slice(0, 50)]);
  if (!res.ok) return { ok: false, why: `发送失败：${res.error}` };
  const messageId = typeof res.data?.message_id === 'string' ? res.data.message_id : null;
  if (!messageId) return { ok: false, why: `发送后没有拿到 message_id：${JSON.stringify(res.data).slice(0, 200)}` };
  const sentAt = new Date().toISOString();
  const undo: LarkRecallUndo = { kind: 'lark.recall', messageId, to: r.to, toName: r.toName, sentAt };
  return { ok: true, detail: `已发给 ${r.toName}（${messageId}）`, undo, postcondition: '拿到了 message_id' };
}

export async function undoLark(u: LarkRecallUndo, run: LarkRunner): Promise<UndoResult> {
  if (Date.now() - new Date(u.sentAt).getTime() > RECALL_WINDOW_MS) return { ok: false, why: `发出已超过 24 小时，撤不回了（${u.toName}）` };
  const res = await run(['im', 'messages', 'delete', '--as', 'bot', '--message-id', u.messageId, '--yes']);
  if (!res.ok) return { ok: false, why: `撤回失败：${res.error}` };
  return { ok: true, detail: `已撤回发给 ${u.toName} 的消息` };
}
