// token 计量：thread/tokenUsage/updated 每次模型请求发一条，turn 结束还会再发一条相同的 last。
// 按线程累计值 total 的增量记账，重复通知的增量是 0，不会多算。第一次见到一条线程时，基线是 total - last，这样第一笔也算进去。

export interface TokenUsageNotification { threadId: string; turnId: string; tokenUsage?: { total?: { totalTokens?: number }; last?: { totalTokens?: number } } }

export class TokenMeter {
  private seen = new Map<string, number>();

  // 返回这条通知新增的 token 数；没有可记的返回 0
  delta(n: TokenUsageNotification): number {
    const total = Number(n.tokenUsage?.total?.totalTokens ?? NaN);
    const last = Number(n.tokenUsage?.last?.totalTokens ?? 0);
    if (!Number.isFinite(total)) return last > 0 ? last : 0;
    const prev = this.seen.get(n.threadId);
    const base = prev === undefined ? Math.max(0, total - last) : prev;
    this.seen.set(n.threadId, Math.max(total, base));
    return Math.max(0, total - base);
  }

  forget(threadId: string): void { this.seen.delete(threadId); }
}
