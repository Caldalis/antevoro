// 文字相似的机械判断：三元组 Jaccard。整理找疑似矛盾、回想去掉近乎重复的条目都用它。

export function trigrams(s: string): Set<string> {
  const t = s.toLowerCase().replace(/[\s\p{P}]/gu, '');
  const out = new Set<string>();
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export const textSimilarity = (a: string, b: string): number => jaccard(trigrams(a), trigrams(b));
