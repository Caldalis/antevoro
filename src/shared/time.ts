// 给用户看的时刻一律本地时间（库里存 ISO UTC）。2026-10-30 阶段 II 第一天：上限到期显示成 09:49，本地其实是 17:49
const p2 = (n: number) => String(n).padStart(2, '0');
export const localTime = (d: Date | string): string => {
  const t = typeof d === 'string' ? new Date(d) : d;
  if (Number.isNaN(t.getTime())) return String(d).slice(0, 16);
  return `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())} ${p2(t.getHours())}:${p2(t.getMinutes())}`;
};
export const localClock = (d: Date | string): string => localTime(d).slice(11);
