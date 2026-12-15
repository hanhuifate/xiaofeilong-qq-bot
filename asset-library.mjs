


import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';


export const DEFAULT_LIBRARY_ROOT = "./runtime/optional/DafeilongAssets/xiaofeilong";


export const SOURCES = ['frames', 'generated', 'stickers'];


export const SOURCE_LABELS = {
  frames: '图库抽帧（真实视频里抽出来的画面）',
  generated: '生图（自己生成的图）',
  stickers: '表情包（角色自己的表情/贴纸）'
};


export const SAMPLE_ROLE = 'sample';


export function isAnimated(file = '') {
  return /\.(gif|webp)$/i.test(String(file || ''));
}


export function hostOf(item = {}) {
  return item.role === SAMPLE_ROLE && item.host ? String(item.host) : String(item.file || '');
}


export function resolveAsset(file, root = DEFAULT_LIBRARY_ROOT) {
  const rel = String(file || '').replace(/\\/g, '/');
  const item = findItem(rel, root);
  if (!item) return {ok: false, code: 'ASSET_NOT_FOUND', file: rel};
  if (item.role === SAMPLE_ROLE && item.host) {
    const host = findItem(item.host, root);
    if (host) return {ok: true, item: host, sample: item, followed: true};

    return {ok: true, item, sample: item, followed: false, hostMissing: item.host};
  }
  return {ok: true, item, sample: null, followed: false};
}


export function samplesOf(file, root = DEFAULT_LIBRARY_ROOT) {
  const it = typeof file === 'object' ? file : findItem(String(file || '').replace(/\\/g, '/'), root);
  if (!it) return [];
  if (it.role === SAMPLE_ROLE) return [it];
  const idx = readIndex(root);
  const rel = String(it.file);
  const listed = (it.samples || []).map(s => findItem(String(s).replace(/\\/g, '/'), root));
  const byHost = idx.items.filter(x => x.role === SAMPLE_ROLE && x.host === rel);
  const seen = new Set();
  return [...listed, ...byHost]
    .filter(x => x && !seen.has(x.file) && (seen.add(x.file), true))
    .sort((a, b) => String(a.file).localeCompare(String(b.file)));
}


const shortLatinCache = new Map();


export function matchesWord(hay = '', word = '') {
  const h = String(hay || '').toLowerCase();
  const w = String(word || '');
  if (!w) return false;
  if (!/^[\x20-\x7e]+$/.test(w) || w.length > 3) return h.includes(w.toLowerCase());
  let re = shortLatinCache.get(w.toLowerCase());
  if (!re) {
    re = new RegExp(`(?<![a-z0-9])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i');
    shortLatinCache.set(w.toLowerCase(), re);
  }
  return re.test(h);
}


export const TAG_RULES = [
  {tag: '角色', words: ['小肥龙', '肥龙', '龙娘', '龙角', '小龙', '吉祥物', '龙鱼']},
  {tag: 'Q版', words: ['Q版', 'q版', '可爱', '软萌', '圆滚滚', '呆萌', '卡通']},
  {tag: '插画', words: ['插画', '扁平', '插画风', '精致卡通', '二次元']},
  {tag: '表情包', words: ['表情包', '贴纸', 'sticker', '梗图']},
  {tag: '动图', words: ['动图', 'gif', '动画表情', '动态表情']},
  {tag: '搞笑', words: ['搞笑', '逗趣', '有趣', '欢乐', '幽默', '一本正经', '好笑', '沙雕']},
  {tag: '机器人', words: ['机器人', 'robot', 'GPT', '人工智能', 'AI', '大模型']},
  {tag: '科技', words: ['科技', 'DeepSeek', '程序', '代码', '数据', '算法', '概率', '终端', '命令行']},
  {tag: '夜景', words: ['夜景', '夜晚', '窗外', '灯光']},
  {tag: '人物', words: ['少女', '女孩', '人物', '成年']},
  {tag: '风景', words: ['风景', '山水', '天空', '森林']},
  {tag: '动物', words: ['鱼', '猫', '狗', '鸟', '动物']},
  {tag: '抽象', words: ['抽象', '几何', '渐变', '色块']},
  {tag: '美食', words: ['美食', '食物', '火锅', '面条', '吃饭']},
  {tag: '游戏', words: ['游戏', '手游', '端游', '打游戏']},
  {tag: '音乐', words: ['音乐', '唱歌', '翻唱', '旋律', '伴奏', '唱歌']},
  {tag: '校园', words: ['校园', '教室', '宿舍', '操场', '学生']},
  {tag: '界面', words: ['界面', '面板', '网页', '窗口', 'UI']},
  {tag: '图表', words: ['图表', '曲线', '折线', '柱状', '饼图']},
  {tag: '文字', words: ['字幕', '标题', '字卡', '大字']},
  {tag: '情绪', words: ['开心', '生气', '无语', '惊讶', '委屈', '得意', '哭']}
];


export const TAG_VOCAB = [
  ...TAG_RULES.map(r => r.tag), 'frames', 'generated', 'stickers'
];


export const TAG_MARKERS = ['精选', '视频帧'];


export const TAG_SYNONYMS = {
  龙娘: '角色', 龙: '角色', 肥龙: '角色', 小龙: '角色', 吉祥物: '角色', 龙鱼: '角色',
  萌: 'Q版', 可爱: 'Q版', q版: 'Q版', 卡通: 'Q版', 呆萌: 'Q版', 萌系: 'Q版', 圆滚滚: 'Q版',
  动漫: '插画', 插画风: '插画', 扁平插画: '插画', 画风: '插画',
  表情: '表情包', 贴纸: '表情包', meme: '表情包', 梗图: '表情包', 表情图: '表情包',
  gif: '动图', 循环图: '动图', 动态: '动图',
  逗趣: '搞笑', 好笑: '搞笑', 幽默: '搞笑', 沙雕: '搞笑', 有趣: '搞笑', 欢乐: '搞笑',
  ai: '机器人', 人工智能: '机器人', gpt: '机器人', 大模型: '机器人', 聊天机器人: '机器人',
  代码: '科技', 编程: '科技', 程序: '科技', 终端: '科技', 命令行: '科技', 数据: '科技',
  it: '科技', 极客: '科技',
  夜晚: '夜景', 夜: '夜景', 灯光: '夜景', 霓虹: '夜景', 夜色: '夜景',
  少女: '人物', 女孩: '人物', 人: '人物', 真人: '人物', 男人: '人物', 男孩: '人物',
  山水: '风景', 天空: '风景', 森林: '风景', 海边: '风景', 户外: '风景',
  猫: '动物', 狗: '动物', 鱼: '动物', 鸟: '动物', 宠物: '动物', 小动物: '动物',
  几何: '抽象', 渐变: '抽象', 色块: '抽象', 抽象画: '抽象',
  吃的: '美食', 食物: '美食', 做饭: '美食', 火锅: '美食', 面: '美食',
  打游戏: '游戏', 电玩: '游戏', game: '游戏',
  唱歌: '音乐', 翻唱: '音乐', 旋律: '音乐', 伴奏: '音乐', 乐器: '音乐', 歌: '音乐',
  教室: '校园', 宿舍: '校园', 操场: '校园', 学生: '校园', 上学: '校园',
  面板: '界面', 网页: '界面', 窗口: '界面', ui: '界面', 软件: '界面', 截图: '界面',
  折线: '图表', 曲线: '图表', 柱状: '图表', 饼图: '图表', 统计图: '图表',
  字幕: '文字', 标题: '文字', 字卡: '文字', 大字: '文字', 有字: '文字',
  开心: '情绪', 生气: '情绪', 无语: '情绪', 惊讶: '情绪', 委屈: '情绪',
  得意: '情绪', 哭笑不得: '情绪', 哭: '情绪', 笑: '情绪', 表情: '情绪'
};


export function tagsFromText(text = '') {
  const hay = String(text || '');
  const out = [];
  for (const rule of TAG_RULES) {
    if (rule.words.some(w => matchesWord(hay, w))) out.push(rule.tag);
  }
  return out;
}


export function normalizeTags(tags = []) {
  const out = [];
  const unknown = [];
  for (const raw of (Array.isArray(tags) ? tags : [])) {
    const text = String(raw || '').trim();
    if (!text) continue;
    const key = text.toLowerCase();

    const canonical = TAG_VOCAB.includes(text) ? text
      : TAG_VOCAB.includes(key) ? key
        : TAG_SYNONYMS[text] || TAG_SYNONYMS[key] || null;
    if (canonical) { if (!out.includes(canonical)) out.push(canonical); continue; }
    if (!out.includes(text)) out.push(text);
    if (!unknown.includes(text)) unknown.push(text);
  }
  return {tags: out, unknown};
}


export function contentTags(item = {}) {
  if (item.role === SAMPLE_ROLE) return [];
  const skip = new Set([String(item.source || ''), ...SOURCES, ...TAG_MARKERS]);
  return (item.tags || []).filter(t => !skip.has(t));
}


export function sha1Of(file) {
  try { return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex'); }
  catch { return ''; }
}


export function sizeOf(file) {
  try {
    const buf = fs.readFileSync(file);

    if (buf[0] === 0x89 && buf[1] === 0x50) {
      return {h: buf.readUInt32BE(20), w: buf.readUInt32BE(16)};
    }

    if (buf[0] === 0x47 && buf[1] === 0x49) {
      return {w: buf.readUInt16LE(6), h: buf.readUInt16LE(8)};
    }

    if (buf[0] === 0xFF && buf[1] === 0xD8) {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xFF) { i++; continue; }
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          return {h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7)};
        }
        i += 2 + len;
      }
    }

    if (buf.subarray(8, 12).toString('ascii') === 'WEBP') {
      return {w: buf.readUIntLE(24, 3) + 1, h: buf.readUIntLE(27, 3) + 1};
    }
  } catch {                       }
  return {w: 0, h: 0};
}


export const indexPath = (root = DEFAULT_LIBRARY_ROOT) => path.join(root, 'index.json');


export function readIndex(root = DEFAULT_LIBRARY_ROOT) {
  try {
    const j = JSON.parse(fs.readFileSync(indexPath(root), 'utf8'));
    if (Array.isArray(j?.items)) return j;
  } catch {                }
  return {version: 1, updatedAt: 0, items: []};
}


export function writeIndex(index, root = DEFAULT_LIBRARY_ROOT) {
  const file = indexPath(root);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const next = {...index, version: 1, updatedAt: Date.now(),
    items: [...(index.items || [])].sort((a, b) => String(a.file).localeCompare(String(b.file)))};
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
  return next;
}


export function addItem({file, source, tags = [], from = '', root = DEFAULT_LIBRARY_ROOT,
  role = '', host = '', samples = null, animated = null} = {}) {
  const idx = readIndex(root);
  const abs = path.resolve(root, file);
  if (!fs.existsSync(abs)) return {ok: false, code: 'ASSET_FILE_MISSING', file};
  const sha1 = sha1Of(abs);
  const dup = sha1 ? idx.items.find(x => x.sha1 === sha1) : null;
  if (dup) {


    let changed = false;
    if (from && !String(dup.from || '').includes(from)) {
      dup.alsoFrom = [...new Set([...(dup.alsoFrom || []), from])];
      changed = true;
    }

    for (const t of [source, ...tags]) {
      if (t && !(dup.tags || []).includes(t)) { dup.tags = [...(dup.tags || []), t]; changed = true; }
    }
    if (changed) writeIndex(idx, root);
    return {ok: true, code: 'ASSET_DUPLICATE', item: dup, deduped: true};
  }
  const {w, h} = sizeOf(abs);
  const rel = String(file).replace(/\\/g, '/');
  const isSample = role === SAMPLE_ROLE && host;
  const item = {
    file: rel,
    source,


    tags: isSample ? [...new Set([source, '抽帧'])] : [...new Set([source, ...tags])],
    bytes: fs.statSync(abs).size, w, h, sha1,
    from: String(from || '').slice(0, 160),
    addedAt: Date.now(),
    ...(isSample ? {role: SAMPLE_ROLE, host: String(host).replace(/\\/g, '/')} : {}),
    ...(animated === null ? {} : {animated: !!animated || isAnimated(rel)})
  };
  idx.items.push(item);


  if (!isSample && Array.isArray(samples) && samples.length) {
    const hostItem = idx.items.find(x => x.file === rel);
    if (hostItem) hostItem.samples = [...new Set(samples.map(s => String(s).replace(/\\/g, '/')))];
  }
  writeIndex(idx, root);
  return {ok: true, code: 'ASSET_ADDED', item};
}


export function attachSamples(host, files = [], {root = DEFAULT_LIBRARY_ROOT} = {}) {
  const idx = readIndex(root);
  const rel = String(host || '').replace(/\\/g, '/');
  const item = idx.items.find(x => x.file === rel);
  if (!item) return {ok: false, code: 'ASSET_NOT_FOUND', file: rel};
  item.samples = [...new Set([...(item.samples || []), ...files.map(f => String(f).replace(/\\/g, '/'))])];
  if (isAnimated(rel)) item.animated = true;
  writeIndex(idx, root);
  return {ok: true, code: 'ASSET_SAMPLES_ATTACHED', item, count: item.samples.length};
}


export function listItems({source = null, tags = [], root = DEFAULT_LIBRARY_ROOT, limit = 500,
  withSamples = false} = {}) {
  const idx = readIndex(root);
  const want = Array.isArray(tags) ? tags.filter(Boolean) : [];
  return idx.items
    .filter(x => withSamples || x.role !== SAMPLE_ROLE)
    .filter(x => (!source || x.source === source))
    .filter(x => !want.length || want.every(t => (x.tags || []).includes(t)))
    .slice(0, Math.max(1, Number(limit) || 500));
}


export function findItem(file, root = DEFAULT_LIBRARY_ROOT) {
  const rel = String(file || '').replace(/\\/g, '/');
  return readIndex(root).items.find(x => x.file === rel) || null;
}


export function untaggedItems({source = null, root = DEFAULT_LIBRARY_ROOT, limit = 60, withFromTags = false} = {}) {
  const idx = readIndex(root);
  const rows = [];
  for (const item of idx.items) {


    if (item.role === SAMPLE_ROLE) continue;
    if (source && item.source !== source) continue;
    let content = contentTags(item);
    if (withFromTags && !content.length) content = tagsFromText(item.from);
    if (content.length) continue;
    rows.push(item);
  }

  return rows
    .sort((a, b) => Number(a.inspectedAt || 0) - Number(b.inspectedAt || 0) || Number(a.addedAt || 0) - Number(b.addedAt || 0))
    .slice(0, Math.max(1, Number(limit) || 60));
}


export function markInspected(files = [], root = DEFAULT_LIBRARY_ROOT) {
  const idx = readIndex(root);
  const want = new Set((Array.isArray(files) ? files : [files]).map(f => String(f || '').replace(/\\/g, '/')));
  let n = 0;
  for (const item of idx.items) {
    if (!want.has(item.file)) continue;
    item.inspectedAt = Date.now(); n++;
  }
  if (n) writeIndex(idx, root);
  return n;
}


export function setTags(file, tags = [], {root = DEFAULT_LIBRARY_ROOT, replace = false, note = ''} = {}) {
  const idx = readIndex(root);
  const rel = String(file || '').replace(/\\/g, '/');
  const item = idx.items.find(x => x.file === rel);
  if (!item) return {ok: false, code: 'ASSET_NOT_FOUND', file: rel};
  const {tags: norm, unknown} = normalizeTags(tags);

  const keep = replace
    ? (item.tags || []).filter(t => t === item.source || SOURCES.includes(t))
    : (item.tags || []);
  item.tags = [...new Set([...keep, ...norm])];
  if (note) item.note = String(note).slice(0, 200);
  item.taggedAt = Date.now();
  item.taggedBy = String(item.taggedBy || 'model');
  writeIndex(idx, root);
  return {ok: true, code: 'ASSET_TAGGED', item, tags: item.tags, unknown};
}


export function markItem(file, mark = '精选', {root = DEFAULT_LIBRARY_ROOT, on = true} = {}) {
  const idx = readIndex(root);
  const rel = String(file || '').replace(/\\/g, '/');
  const item = idx.items.find(x => x.file === rel);
  if (!item) return {ok: false, code: 'ASSET_NOT_FOUND', file: rel};
  const marks = new Set(item.marks || []);
  if (on) marks.add(String(mark)); else marks.delete(String(mark));
  item.marks = [...marks];
  if (on) item.taggedAt = Date.now();
  writeIndex(idx, root);
  return {ok: true, code: 'ASSET_MARKED', item};
}


export function removeItem(file, {root = DEFAULT_LIBRARY_ROOT, purge = false, reason = ''} = {}) {
  const idx = readIndex(root);
  const rel = String(file || '').replace(/\\/g, '/');
  const at = idx.items.findIndex(x => x.file === rel);
  if (at < 0) return {ok: false, code: 'ASSET_NOT_FOUND', file: rel};
  const item = idx.items[at];
  idx.items.splice(at, 1);


  for (const other of idx.items) {
    let touched = false;
    if (Array.isArray(other.samples) && other.samples.includes(rel)) {
      other.samples = other.samples.filter(s => s !== rel); touched = true;
    }
    if (Array.isArray(other.alsoFrom) && other.alsoFrom.some(x => String(x).includes(rel))) {
      other.alsoFrom = other.alsoFrom.filter(x => !String(x).includes(rel)); touched = true;
    }
    if (touched) other.updatedAt = Date.now();
  }


  const orphans = Array.isArray(item.samples) ? [...item.samples] : [];
  if (orphans.length) {
    for (let i = idx.items.length - 1; i >= 0; i--) {
      if (orphans.includes(idx.items[i].file)) idx.items.splice(i, 1);
    }
  }


  writeIndex(idx, root);
  const files = [rel, ...orphans];
  const moved = [], failed = [];
  for (const f of files) {
    const abs = path.join(root, f);
    if (!fs.existsSync(abs)) continue;
    try {
      if (purge) fs.rmSync(abs, {force: true});
      else {
        const dst = path.join(root, '_removed', f.replace(/\//g, '__'));
        fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.rmSync(dst, {force: true});
        fs.renameSync(abs, dst);
      }
      moved.push(f);
    } catch (error) { failed.push({file: f, error: String(error?.message || error).slice(0, 120)}); }
  }
  return {ok: true, code: purge ? 'ASSET_PURGED' : 'ASSET_REMOVED',
    file: rel, removed: moved, samples: orphans, failed,
    tags: item.tags || [], reason: String(reason || '').slice(0, 160)};
}


export function assetText(item = {}, {root = DEFAULT_LIBRARY_ROOT} = {}) {


  const motion = (item.animated || isAnimated(item.file))
    ? ['动图', `动效${Array.isArray(item.samples) && item.samples.length ? `（${item.samples.length}帧样本）` : ''}`] : [];
  const parts = [
    ...contentTags(item),
    ...motion,
    ...(item.marks || []),
    String(item.from || '').replace(/图库抽帧|生图（无 prompt 记录）|表情包原始文件|表情包静帧/g, ' ').trim()
  ].filter(Boolean);
  return (parts.length ? parts.join('；') : String(item.file || '')).slice(0, 400);
}


export function dedupeLibrary({root = DEFAULT_LIBRARY_ROOT, apply = false, onLog = null} = {}) {
  const log = m => { try { onLog?.(m); } catch {                } };
  const idx = readIndex(root);
  const prefer = {frames: 0, generated: 1, stickers: 2};
  const rank = item => prefer[item.source] ?? 9;


  const groups = new Map();
  const files = [];
  for (const source of SOURCES) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, source)); } catch { continue; }
    for (const name of names) {
      const rel = `${source}/${name}`;
      const abs = path.join(root, source, name);
      let stat = null;
      try { stat = fs.statSync(abs); } catch { continue; }
      if (!stat.isFile()) continue;
      const sha1 = sha1Of(abs);
      if (!sha1) continue;
      files.push({rel, abs, sha1, source, bytes: stat.size});
    }
  }
  for (const f of files) {
    if (!groups.has(f.sha1)) groups.set(f.sha1, []);
    groups.get(f.sha1).push(f);
  }

  const indexed = new Map(idx.items.map(x => [x.file, x]));
  const moved = [];
  let dropped = 0;

  for (const [sha1, group] of groups) {
    if (group.length < 2) continue;
    const known = idx.items.filter(x => x.sha1 === sha1);

    const sorted = [...group].sort((a, b) => {
      const ia = indexed.get(a.rel), ib = indexed.get(b.rel);
      return rank(a) - rank(b)
        || Number(ia?.addedAt || Number.MAX_SAFE_INTEGER) - Number(ib?.addedAt || Number.MAX_SAFE_INTEGER)
        || a.rel.localeCompare(b.rel);
    });
    const keepFile = sorted[0];
    const keepItem = indexed.get(keepFile.rel) || known[0] || null;
    const rest = sorted.slice(1);

    for (const dup of rest) {
      const dupItem = indexed.get(dup.rel);
      if (apply) {
        const dir = path.join(root, '_dupes');
        try {
          fs.mkdirSync(dir, {recursive: true});

          const dst = path.join(dir, `${dup.source}__${path.basename(dup.rel)}`);
          if (fs.existsSync(dst)) fs.rmSync(dst, {force: true});
          fs.renameSync(dup.abs, dst);
        } catch (error) {
          log(`移不动 ${dup.rel}：${String(error?.message || error).slice(0, 100)}`);
          continue;
        }
      }

      if (keepItem) {
        const froms = new Set(keepItem.alsoFrom || []);
        const lostFrom = dupItem?.from || `库内重复副本 ${dup.rel}`;
        if (!String(keepItem.from || '').includes(lostFrom)) froms.add(String(lostFrom).slice(0, 160));
        keepItem.alsoFrom = [...froms];
        keepItem.tags = [...new Set([...(keepItem.tags || []), dup.source, ...(dupItem?.tags || []).filter(t => TAG_VOCAB.includes(t))])];
        if (!keepItem.bytes && dup.bytes) keepItem.bytes = dup.bytes;
        if (!keepItem.inspectedAt && dupItem?.inspectedAt) keepItem.inspectedAt = dupItem.inspectedAt;
      }


      const at = dupItem ? idx.items.indexOf(dupItem) : -1;
      if (at >= 0) { idx.items.splice(at, 1); dropped++; }
      moved.push({file: dup.rel, kept: keepFile.rel, sha1: sha1.slice(0, 12), source: dup.source});
      log(`${apply ? '移走' : '可移走'} ${dup.rel}（与 ${keepFile.rel} 同一张）`);
    }
  }

  if (apply && moved.length) writeIndex(idx, root);
  else if (apply && dropped) writeIndex(idx, root);

  return {ok: true, apply, moved, movedCount: moved.length, removedFromIndex: dropped,
    groups: moved.length ? new Set(moved.map(m => m.sha1)).size : 0,
    totalFiles: files.length, indexed: idx.items.length};
}


export function summary(root = DEFAULT_LIBRARY_ROOT) {
  const idx = readIndex(root);
  const bySource = {};
  const byTag = {};
  const byMark = {};
  let untagged = 0, samples = 0, animated = 0;
  for (const x of idx.items) {
    if (x.role === SAMPLE_ROLE) { samples++; continue; }
    bySource[x.source] = (bySource[x.source] || 0) + 1;
    for (const t of (x.tags || [])) byTag[t] = (byTag[t] || 0) + 1;
    for (const m of (x.marks || [])) byMark[m] = (byMark[m] || 0) + 1;
    if (x.animated || isAnimated(x.file)) animated++;
    if (!contentTags(x).length) untagged++;
  }
  const total = Object.values(bySource).reduce((s, n) => s + n, 0);
  return {total, bySource, byTag, byMark, untagged, animated, samples,
    indexed: idx.items.length, updatedAt: idx.updatedAt};
}