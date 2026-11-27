import type { TellReply } from '../tell.ts';

// 把心智对一句话的回音写成一段短文字，交给插件在聊天里转述；聊天里读的，不带命令行的那些提示

const MAX_DID = 5;

export function renderTellReply(r: TellReply | { state: 'sent' }): string {
  switch (r.state) {
    case 'sent': return '已交给它，这一拍就叫醒。';
    case 'done': {
      const head = r.said ?? (r.did.length ? '想完了。' : '想完了，这次没有动手。');
      const did = r.did.slice(0, MAX_DID).map((d) => `· ${d}`);
      if (r.did.length > MAX_DID) did.push(`· 还有 ${r.did.length - MAX_DID} 步没列`);
      const inbox = r.items.length ? [`放进收件箱等你的有 ${r.items.length} 条（桌面端或菜单栏里看，点头才落地）。`] : [];
      return [head, ...did, ...inbox].join('\n');
    }
    case 'failed': return `这次没醒成：${r.error || '出错'}。${r.retryAt ? '这句话已排队，稍后自动补上。' : '这句话不会自动重试。'}`;
    case 'deferred': return `推迟了：${r.why}。到时会带上你这句话。`;
    case 'dropped': return `守卫挡下了这次唤醒：${r.why}。这句话记下了，但没有叫醒它。`;
    case 'halted': return `紧急停止中（${r.why}）：这句话记下了，现在不会叫醒它。`;
  }
}
