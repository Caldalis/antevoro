// 给用户看的时刻一律本地时间（库里存 ISO UTC）。2026-10-30 阶段 II 第一天：上限到期显示成 09:49，本地其实是 17:49
const p2 = (n: number) => String(n).padStart(2, '0');
export const localTime = (d: Date | string): string => {
  const t = typeof d === 'string' ? new Date(d) : d;
  if (Number.isNaN(t.getTime())) return String(d).slice(0, 16);
  return `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())} ${p2(t.getHours())}:${p2(t.getMinutes())}`;
};
export const localClock = (d: Date | string): string => localTime(d).slice(11);

export function humanMs(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} 小时 ${m % 60} 分`;
  return `${Math.floor(h / 24)} 天`;
}
