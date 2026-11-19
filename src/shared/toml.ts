// 够读 ~/.antevoro/config.toml 的最小 TOML 子集：表头、点号表头、字符串、数字（含下划线）、布尔、单行或多行数组、注释。
export type TomlValue = string | number | boolean | TomlValue[] | { [k: string]: TomlValue };

export function parseToml(text: string): Record<string, TomlValue> {
  const root: Record<string, TomlValue> = {};
  let table = root;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = stripComment(lines[i]!).trim();
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      table = root;
      for (const part of header[1]!.split('.').map((s) => s.trim().replace(/^"|"$/g, ''))) {
        const next = table[part];
        if (next && typeof next === 'object' && !Array.isArray(next)) table = next as Record<string, TomlValue>;
        else { const t: Record<string, TomlValue> = {}; table[part] = t; table = t; }
      }
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) throw new Error(`toml: 第 ${i + 1} 行不是 key = value：${line}`);
    const key = line.slice(0, eq).trim().replace(/^"|"$/g, '');
    let raw = line.slice(eq + 1).trim();
    if (raw.startsWith('[') && !raw.endsWith(']')) {
      while (i + 1 < lines.length && !raw.endsWith(']')) raw += ' ' + stripComment(lines[++i]!).trim();
    }
    table[key] = parseValue(raw, i + 1);
  }
  return root;
}

export function stripComment(line: string): string {
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && line[i - 1] !== '\\') inStr = !inStr;
    if (c === '#' && !inStr) return line.slice(0, i);
  }
  return line;
}

function parseValue(raw: string, lineNo: number): TomlValue {
  if (raw.startsWith('"')) return JSON.parse(raw);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw.startsWith('[')) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner).map((s) => parseValue(s.trim(), lineNo));
  }
  const num = raw.replace(/_/g, '');
  if (/^-?\d+(\.\d+)?$/.test(num)) return Number(num);
  throw new Error(`toml: 第 ${lineNo} 行无法解析的值：${raw}`);
}

function splitTopLevel(s: string): string[] {
  const out: string[] = []; let depth = 0; let inStr = false; let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '"' && s[i - 1] !== '\\') inStr = !inStr;
    if (!inStr) {
      if (c === '[') depth++;
      if (c === ']') depth--;
      if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
