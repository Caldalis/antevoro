import { request, signal as sendSignal, ping, subscribe } from './client.ts';
import { showSome } from './inbox.ts';
import { ANTEVORO_HOME } from '../shared/config.ts';
import { localTime } from '../shared/time.ts';
import { readLanguage, type Lang } from '../shared/locale.ts';
import type { TellReply } from '../daemon/tell.ts';

// antevoro tell <一句话>（D75）：说完等这次唤醒结束，打印心智做了什么、睡前说了什么、放进收件箱等你的条目。
// 不是聊天：回的只是这一次唤醒的结果。--no-wait 说完就走；daemon 没在跑就留在 spool 里。

const WAIT_MS = 35 * 60_000;   // 一次唤醒最长三十来分钟就会被看门狗打断

async function plain(text: string, lang: Lang, note = ''): Promise<void> {
  const zh = lang === 'zh';
  const via = await sendSignal(ANTEVORO_HOME, { source: 'user', type: 'user.told', summary: text, salience: 3 });
  const base = via === 'socket'
    ? (zh ? '已交给 daemon，这一拍就叫醒心智' : 'Sent to daemon; waking Chief on the next tick')
    : (zh ? 'daemon 没在跑：留在 spool/ 里，它一起来就叫醒心智' : 'Daemon is not running; queued in spool/ until it starts');
  console.log(`${base}${note ? (zh ? `（${note}）` : ` (${note})`) : ''}`);
}

export async function tell(text: string, wait: boolean): Promise<void> {
  const lang = readLanguage(ANTEVORO_HOME);
  const zh = lang === 'zh';
  if (!wait || !(await ping(ANTEVORO_HOME))) return plain(text, lang);
  console.log(zh
    ? '已交给 daemon，等心智这次醒来的结果（Ctrl-C 不等了，不影响它；不想等用 --no-wait）…'
    : 'Sent to daemon; waiting for Chief to finish this wake (Ctrl-C to exit without interrupting; use --no-wait to skip waiting)...');
  let woke = false, warned = false;
  const trouble = (msg: string) => {
    if (warned) return;
    warned = true;
    console.log(zh
      ? `模型那边连不上，引擎在重连（${msg.slice(0, 80)}）。可以 Ctrl-C 不等：这句话不会丢，连上之后会补。`
      : `Model connection issue; retrying (${msg.slice(0, 80)}). You can press Ctrl-C safely — your message is queued.`);
  };
  const sub = await subscribe(ANTEVORO_HOME, ['wake'], (e) => {
    if (e.data.phase === 'trouble') return trouble(String(e.data.message ?? ''));
    if (woke || e.data.phase !== 'started' || !((e.data.reasons as string[] | undefined) ?? []).some((r) => r.includes(text))) return;
    woke = true;
    console.log(zh ? `心智醒了（${String(e.data.wakeId)}），等它想完…` : `Chief woke (${String(e.data.wakeId)}); waiting for result...`);
  });
  const now = (sub?.snapshot as { chief?: { trouble?: string | null } } | null)?.chief?.trouble;
  if (now) trouble(now);
  const r = await request<TellReply | { state: 'sent' }>(ANTEVORO_HOME, { kind: 'tell', text, wait: true }, WAIT_MS, { spool: false });
  sub?.close();
  if (r.reply) return render(r.reply, lang);
  if (/无法处理的请求/.test(r.why ?? '')) {
    return plain(text, lang, zh
      ? '这个 daemon 是旧版本，不会回话；antevoro service restart 之后就有'
      : 'This daemon is an older version without inline replies; run antevoro service restart to upgrade');
  }
  console.log(zh
    ? `没等到结果（${r.why ?? '未知'}）。这句话有没有交到心智手里：antevoro wakes 看最近一次唤醒`
    : `Timed out waiting for result (${r.why ?? 'unknown'}). Check antevoro wakes to see whether Chief handled it.`);
  process.exitCode = 1;
}

function render(r: TellReply | { state: 'sent' }, lang: Lang): void {
  const zh = lang === 'zh';
  switch (r.state) {
    case 'sent': console.log(zh ? '已交给 daemon，这一拍就叫醒心智' : 'Sent to daemon; waking Chief on the next tick'); return;
    case 'done':
      console.log(zh
        ? `心智醒了 ${r.seconds} 秒（${r.wakeId}）${r.did.length ? '，它做了：' : '，这次没有动手。'}`
        : `Chief woke for ${r.seconds}s (${r.wakeId})${r.did.length ? ' and did:' : ' — took no actions.'}`);
      for (const d of r.did) console.log(`  · ${d}`);
      if (r.said) console.log(`${zh ? '它说：' : 'Chief said: '}${r.said}`);
      if (r.items.length) {
        console.log(zh ? `\n这次放进收件箱、等你的 ${r.items.length} 条：` : `\n${r.items.length} ${r.items.length === 1 ? 'item' : 'items'} added to Inbox:`);
        showSome(r.items.map((i) => i.id));
      } else {
        console.log(zh ? '之后有结果会进收件箱（菜单栏图标，或 antevoro inbox）。' : 'Follow-ups will land in your Inbox (menubar icon or antevoro inbox).');
      }
      return;
    case 'failed':
      console.log(zh ? `✗ 心智这次没醒成：${r.error || '出错'}` : `✗ Wake failed: ${r.error || 'error'}`);
      if (r.did.length) { console.log(zh ? '出错之前它已经做了：' : 'Actions taken before failure:'); for (const d of r.did) console.log(`  · ${d}`); }
      console.log(!r.retryAt
        ? (zh ? '这句话不会自动重试。' : 'This message will not retry automatically.')
        : r.offline
          ? (zh
            ? `你这句话没有丢：已排队，模型网关一连上就补（连不上的话 ${localTime(r.retryAt).slice(11)} 再试一次），试成之前一直排着（antevoro status 看排队的事）。`
            : `Your message is queued and will run as soon as the model gateway is reachable (next check ${localTime(r.retryAt).slice(11)}; see antevoro status).`)
          : (zh
            ? `你这句话没有丢：已排队，${localTime(r.retryAt).slice(11)} 左右再试，试成之前一直排着（antevoro status 看排队的事）。`
            : `Your message is queued to retry around ${localTime(r.retryAt).slice(11)} (see antevoro status).`));
      process.exitCode = 1;
      return;
    case 'deferred': console.log(zh ? `推迟到 ${localTime(r.until).slice(11)}：${r.why}。到时会带上你这句话。` : `Deferred until ${localTime(r.until).slice(11)}: ${r.why}. Your message will be included then.`); return;
    case 'dropped': console.log(zh ? `✗ 守卫挡下了这次唤醒：${r.why}。这句话记在经历里，但没有叫醒心智（antevoro guard 看守卫的值）。` : `✗ Blocked by guard: ${r.why}. Message was recorded but Chief was not woken (check antevoro guard).`); process.exitCode = 1; return;
    case 'halted': console.log(zh ? `✗ 紧急停止中（${r.why}）：这句话记下了，现在不会叫醒心智。antevoro resume 之后它醒来会看到。` : `✗ Emergency stop active (${r.why}): message recorded, Chief not woken. Run antevoro resume to continue.`); process.exitCode = 1; return;
    default: console.log(zh ? `daemon 的回执看不懂：${JSON.stringify(r).slice(0, 300)}` : `Unrecognized daemon reply: ${JSON.stringify(r).slice(0, 300)}`); process.exitCode = 1;
  }
}
