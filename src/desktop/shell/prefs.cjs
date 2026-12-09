// @ts-check
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const path = require('node:path');

// 外观偏好：主题、强调色、字号、字体、动效。存在这个应用自己的用户数据目录里，不进 ~/.antevoro。
// 放在壳这边是因为开窗口之前就要知道主题，否则深色用户每次启动先看到一下白底。
// 可选的值在界面那边（ui/appearance.ts）也有一份，带着给人看的名字；两边要一致。

/** @typedef {'ask' | 'ui' | 'all'} QuitBehavior */
/** @typedef {{ language: 'en' | 'zh', theme: 'system' | 'light' | 'dark', palette: string, accent: string, fontSize: number, font: string, motion: boolean, quitBehavior: QuitBehavior }} Prefs */

/** @type {Prefs} */
const DEFAULTS = { language: 'en', theme: 'system', palette: 'classic', accent: 'graphite', fontSize: 14, font: 'system', motion: true, quitBehavior: 'ask' };

/** @type {Record<keyof Prefs, unknown[]>} */
const ALLOWED = {
  language: ['en', 'zh'],
  theme: ['system', 'light', 'dark'],
  palette: ['classic', 'paper', 'slate', 'sage', 'ink'],
  accent: ['graphite', 'amber', 'blue', 'green', 'violet', 'rose'],
  fontSize: [13, 14, 15, 16, 18],
  font: ['system', 'serif'],
  motion: [true, false],
  quitBehavior: ['ask', 'ui', 'all'],
};

// 窗口底色要和对应配色风格的 --paper 一致：界面画出第一帧之前，窗口露出来的就是它
const PALETTE_PAPER = {
  classic: { light: '#fbfbfc', dark: '#141518' },
  paper: { light: '#f7f4ee', dark: '#161412' },
  slate: { light: '#f4f7fb', dark: '#11161d' },
  sage: { light: '#f3f6f3', dark: '#121613' },
  ink: { light: '#ffffff', dark: '#0b0b0c' },
};
const PAPER = PALETTE_PAPER.classic;

/** @param {string | undefined} palette @param {boolean} dark @returns {string} */
function paperColor(palette, dark) {
  const pair = (palette && PALETTE_PAPER[/** @type {keyof typeof PALETTE_PAPER} */ (palette)]) || PAPER;
  return dark ? pair.dark : pair.light;
}

// electron 用到时才取：核对偏好的那部分（clean）不依赖它，测试里能直接跑
const file = () => path.join(require('electron').app.getPath('userData'), 'appearance.json');
const boundsFile = () => path.join(require('electron').app.getPath('userData'), 'window.json');

/** @typedef {{ x?: number, y?: number, width: number, height: number }} WindowBounds */

/** @param {unknown} raw @returns {WindowBounds | null} */
function cleanBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const b = /** @type {Record<string, unknown>} */ (raw);
  const width = typeof b.width === 'number' && Number.isFinite(b.width) ? Math.round(b.width) : 0;
  const height = typeof b.height === 'number' && Number.isFinite(b.height) ? Math.round(b.height) : 0;
  if (width < 940 || height < 620 || width > 6000 || height > 4000) return null;
  const out = /** @type {WindowBounds} */ ({ width, height });
  if (typeof b.x === 'number' && Number.isFinite(b.x)) out.x = Math.round(b.x);
  if (typeof b.y === 'number' && Number.isFinite(b.y)) out.y = Math.round(b.y);
  return out;
}

/** @returns {WindowBounds | null} */
function loadBounds() {
  try { return cleanBounds(JSON.parse(readFileSync(boundsFile(), 'utf8'))); } catch { return null; }
}

/** @param {unknown} raw */
function saveBounds(raw) {
  const bounds = cleanBounds(raw);
  if (!bounds) return;
  try {
    const target = boundsFile();
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(`${target}.tmp`, `${JSON.stringify(bounds)}\n`);
    renameSync(`${target}.tmp`, target);
  } catch { /* 写不下不影响正常使用 */ }
}

/** 不认识的键丢掉，不在可选范围里的值退回默认 @param {unknown} raw @returns {Prefs} */
function clean(raw) {
  /** @type {any} */
  const out = { ...DEFAULTS };
  if (raw && typeof raw === 'object') {
    for (const key of /** @type {Array<keyof Prefs>} */ (Object.keys(DEFAULTS))) {
      const v = /** @type {any} */ (raw)[key];
      if (ALLOWED[key].includes(v)) out[key] = v;
    }
  }
  return out;
}

/** @returns {Prefs} */
function load() {
  try { return clean(JSON.parse(readFileSync(file(), 'utf8'))); } catch { return { ...DEFAULTS }; }
}

/** @param {unknown} raw @returns {Prefs} */
function save(raw) {
  const prefs = clean(raw);
  const target = file();
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(`${target}.tmp`, `${JSON.stringify(prefs, null, 2)}\n`);
  renameSync(`${target}.tmp`, target);
  return prefs;
}

module.exports = { load, save, clean, loadBounds, saveBounds, cleanBounds, PAPER, paperColor };
