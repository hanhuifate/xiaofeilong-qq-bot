


import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';


const run = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});


export const CELL_WIDTH = 400;
export const CELL_HEIGHT = 300;

export const PER_SHEET = 12;

const FONTS = [
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/msyhbd.ttc',
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/arial.ttf',
  '/System/Library/Fonts/PingFang.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
];


function secondsOf(value) {
  if (value === null || value === undefined || value === '') return NaN;
  return Number(value);
}


export function sheetLayout(count = 0, { maxCols = 4 } = {}) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (!n) return { cols: 0, rows: 0 };
  const cap = Math.max(1, Math.min(4, Math.floor(Number(maxCols) || 4)));
  let cols;
  if (n <= 2) cols = n;
  else if (n <= 4) cols = 2;
  else if (n <= 6) cols = 3;
  else cols = cap;
  return { cols, rows: Math.ceil(n / cols) };
}


export function splitForSheets(items = [], perSheet = PER_SHEET) {

  const list = Array.isArray(items) ? items.filter(item => item !== null && item !== undefined) : [];
  const size = Math.max(1, Math.floor(Number(perSheet) || PER_SHEET));
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function firstFont(explicit = '') {
  const given = String(explicit || '');
  if (given && fs.existsSync(given)) return given;
  for (const candidate of FONTS) {
    try { if (fs.existsSync(candidate)) return candidate; } catch {             }
  }
  return '';
}


export async function contactSheet({
  exec = null, binary = '', paths = [], times = [], out = '',
  cols = 0, cellWidth = CELL_WIDTH, cellHeight = CELL_HEIGHT,
  font = '', timeoutMs = 30000, quality = 3
} = {}) {
  const files = (Array.isArray(paths) ? paths : [])
    .map(file => String(file || ''))
    .filter(file => file && fs.existsSync(file));
  if (!files.length) return { ok: false, code: 'SHEET_NO_FRAMES' };
  if (files.length < 2) return { ok: false, code: 'SHEET_TOO_FEW' };
  const target = String(out || '');
  if (!target) return { ok: false, code: 'SHEET_NO_OUTPUT' };
  if (!binary) return { ok: false, code: 'SHEET_NO_FFMPEG' };

  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const layout = sheetLayout(files.length, { maxCols: cols || 4 });


  let fontName = '';
  const source = firstFont(font);
  if (source) {
    fontName = 'sheet-font' + path.extname(source);
    const copy = path.join(dir, fontName);
    try {
      if (!fs.existsSync(copy) || fs.statSync(copy).size !== fs.statSync(source).size) {
        fs.copyFileSync(source, copy);
      }
    } catch { fontName = ''; }
  }

  const args = ['-hide_banner', '-loglevel', 'error'];
  for (const file of files) args.push('-i', file);

  const parts = files.map((_, i) => {
    const second = secondsOf(times[i]);
    const label = Number.isFinite(second) ? `${Math.round(second)}s` : `${i + 1}`;
    const text = label.replace(/'/g, '');
    const draw = fontName
      ? `,drawtext=fontfile=${fontName}:text='${text}':x=10:y=8:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.55`
      : '';
    return `[${i}:v]scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=decrease,`
      + `pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2:black,setsar=1${draw}[v${i}]`;
  });
  const positions = files.map((_, i) => {
    const col = i % layout.cols;
    const row = Math.floor(i / layout.cols);
    return `${col * cellWidth}_${row * cellHeight}`;
  });
  const graph = files.length === 1
    ? parts[0]
    : [...parts, `${files.map((_, i) => `[v${i}]`).join('')}xstack=inputs=${files.length}`
      + `:layout=${positions.join('|')}:fill=black`].join(';');

  args.push('-filter_complex', graph, '-frames:v', '1', '-q:v', String(quality), '-y', target);

  const doExec = exec || run;
  try {
    await doExec(binary, args, { timeout: timeoutMs, maxBuffer: 1 << 22, cwd: dir });
  } catch (error) {
    const message = String(error?.stderr || error?.message || '');
    return { ok: false, code: /fontfile|drawtext/i.test(message) ? 'SHEET_FONT_FAILED' : 'SHEET_FAILED' };
  }
  try {
    const stat = fs.statSync(target);
    if (!stat.size) return { ok: false, code: 'SHEET_EMPTY' };
    return {
      ok: true, path: target, cols: layout.cols, rows: layout.rows,
      kb: Math.round(stat.size / 1024),
      times: files.map((_, i) => (Number.isFinite(secondsOf(times[i])) ? Math.round(secondsOf(times[i])) : i + 1))
    };
  } catch {
    return { ok: false, code: 'SHEET_FAILED' };
  }
}
