// 密钥模式过滤（architecture-v3 §6.6、§16）：手的报告进库之前先洗一遍。冷启动手会读 shell 历史，报告里不能带 key。
// 宁可多洗：洗掉的只是报告里的引用，原件还在用户机器上。

const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[私钥已隐去]'],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[已隐去]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh*_[已隐去]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA[已隐去]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox*-[已隐去]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[JWT 已隐去]'],
  [/\bBearer\s+[A-Za-z0-9_\-.=]{16,}/g, 'Bearer [已隐去]'],
  [/\b(api[_-]?key|access[_-]?key|secret[_-]?key|token|secret|password|passwd|authorization)(\s*[:=]\s*|\s+)['"]?([A-Za-z0-9_\-./+=]{12,})['"]?/gi, '$1$2[已隐去]'],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}
