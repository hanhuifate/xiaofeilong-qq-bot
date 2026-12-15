


import fs from 'node:fs';
import path from 'node:path';


export const KIND_LABEL = {
  event: '聊天事件',
  memory: '提炼记忆',
  bili: '视频字幕',
  sticker: '表情包',
  asset: '素材图',
};

const MAX_TEXT = 4000;

function cut(text) {
  const value = String(text ?? '');
  return value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) + `\n…（共 ${value.length} 字，此处截断）` : value;
}

function ts(value) {
  const n = Number(value) || 0;
  return n > 0 ? new Date(n).toISOString() : '';
}


export function resolvePoint({ db, root, assetRoot, point } = {}) {
  const kind = String(point?.kind || '');
  const id = String(point?.id || '');
  const chat = String(point?.chat || '');
  const segment = Number(point?.segment) || 0;


  if (db) {
    let row;
    try {
      row = db.prepare(`SELECT kind,chat,subject_id,segment,model,revision,dimensions,updated_at
        FROM embedding_vectors WHERE kind=? AND chat=? AND subject_id=? AND segment=?`)
        .get(kind, chat, id, segment);
    } catch { row = null; }
    if (!row) return { available: false, reason: 'POINT_NOT_FOUND' };
  }

  const base = { available: true, kind, kindLabel: KIND_LABEL[kind] || kind, id, chat, segment,

    chatLabel: chat.startsWith('private:') ? `私聊 ${chat.slice(8)}` : chat || '（无会话）' };

  try {
    if (kind === 'memory') return { ...base, ...memoryDetail(db, id) };
    if (kind === 'event') return { ...base, ...eventDetail(db, chat, id) };
    if (kind === 'bili') return { ...base, ...biliDetail(db, id) };
    if (kind === 'sticker') return { ...base, ...stickerDetail(db, root, id) };
    if (kind === 'asset') return { ...base, ...assetDetail(assetRoot, id) };
  } catch (error) {
    return { ...base, available: false, reason: 'SOURCE_READ_FAILED', detail: String(error.message).slice(0, 160) };
  }

  return { ...base, topic: '未知类型', body: '', note: `向量库里有 kind=${kind}，但面板还不知道它对应哪张源表。` };
}

function memoryDetail(db, id) {
  const row = db.prepare(`SELECT id,chat,user,kind,memory_key,text,importance,status,confidence,
    source_kind,visibility,at,updated_at,expires FROM learned_memories WHERE id=?`).get(id);
  if (!row) return { available: false, reason: 'MEMORY_ROW_MISSING', note: '这条向量对应的记忆行已经不在库里了。' };
  return {
    topic: row.memory_key || '（无标题）',
    body: cut(row.text),
    facts: [
      ['记忆类型', row.kind], ['重要度', String(row.importance)], ['状态', row.status],
      ['来源', row.source_kind || '（未标）'], ['可见范围', row.visibility],
      ['写入时间', ts(row.at)], ['更新时间', ts(row.updated_at)],
      ['过期', Number(row.expires) > 0 ? ts(row.expires) : '长期有效'],
      ['归属人', row.user || '（全体）'],
    ],
  };
}

function eventDetail(db, chat, id) {
  const row = db.prepare('SELECT chat,id,at,user,role,text FROM chat_events WHERE chat=? AND id=?').get(chat, id);
  if (!row) return { available: false, reason: 'EVENT_ROW_MISSING', note: '这条消息已经不在聊天记录里了。' };
  return {
    topic: row.role === 'assistant' ? '她说的' : '对方说的',
    body: cut(row.text),


    note: '这是被向量化入库的那条原始消息。',
    facts: [['角色', row.role], ['发言人', row.user || '（未记录）'], ['时间', ts(row.at)]],
  };
}

function biliDetail(db, id) {
  const row = db.prepare(`SELECT c.id,c.bvid,c.page,c.kind,c.text,c.importance,c.status,
    c.created_at,c.updated_at,v.title video_title,v.owner video_owner
    FROM bili_cards c LEFT JOIN bili_videos v ON v.bvid=c.bvid WHERE c.id=?`).get(id);
  if (!row) return { available: false, reason: 'BILI_CARD_MISSING', note: '这张卡片已经不在知识库里了。' };
  return {
    topic: row.video_title || row.bvid,
    body: cut(row.text),
    facts: [
      ['卡片类型', row.kind], ['视频', row.video_title || row.bvid],
      ['UP主', row.video_owner || '（未记录）'], ['分P', String(row.page)],
      ['重要度', String(row.importance)], ['状态', row.status], ['入库时间', ts(row.created_at)],
    ],
  };
}

function stickerDetail(db, root, id) {
  const row = db.prepare(`SELECT id,kind,chat,user,label,description,prompt,extension,width,height,
    animated,frames,uses,at,last_used_at FROM sticker_items WHERE id=?`).get(id);
  if (!row) return { available: false, reason: 'STICKER_ROW_MISSING', note: '这张表情已经不在图架上了。' };
  const file = path.join(root, 'data', 'stickers', `${row.id}.${row.extension}`);
  return {
    topic: row.description ? '图架表情' : '（还没有语义描述）',
    body: cut([row.label, row.description].filter(Boolean).join('\n')),
    image: fs.existsSync(file) ? { api: 'sticker', key: row.id } : null,
    facts: [
      ['来源', row.kind === 'generated' ? '她自己画的' : '聊天里收到的'],
      ['尺寸', row.width && row.height ? `${row.width}×${row.height}` : '（未知）'],
      ['动图', Number(row.animated) ? `是（${Number(row.frames) || 0} 帧）` : '否'],
      ['用过几次', String(row.uses)], ['入库', ts(row.at)],
      ['上次使用', Number(row.last_used_at) > 0 ? ts(row.last_used_at) : '还没用过'],
      ['生成提示词', row.prompt || '（无）'],
    ],
    note: row.description ? '' : '这张还没有语义描述，所以按文字搜不到它，只能按图翻。',
  };
}

function assetDetail(assetRoot, file) {

  const indexFile = path.join(assetRoot, 'index.json');
  let item = null;
  try {
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    item = (index.items || []).find(entry => entry.file === file) || null;
  } catch {                           }
  if (!item) return { available: false, reason: 'ASSET_NOT_IN_INDEX', note: '素材库索引里没有这条，不猜它是什么。' };
  const abs = path.join(assetRoot, item.file);
  return {
    topic: (item.tags || []).slice(0, 4).join(' · ') || '素材图',
    body: cut(item.from || ''),
    image: fs.existsSync(abs) ? { api: 'asset', key: item.file } : null,
    facts: [
      ['来源', item.source], ['标签', (item.tags || []).join('、') || '（无标签）'],
      ['尺寸', item.w && item.h ? `${item.w}×${item.h}` : '（未知）'],
      ['体积', item.bytes ? `${Math.round(item.bytes / 1024)} KB` : '（未知）'],
      ['入库', ts(item.addedAt)],
    ],
    note: "素材库在 ./runtime/optional/DafeilongAssets/xiaofeilong，与她的声音库并列。",
  };
}


export function imageFileFor({ db, root, assetRoot, api, key } = {}) {
  const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
  if (api === 'sticker') {
    const row = db?.prepare('SELECT id,extension FROM sticker_items WHERE id=?').get(String(key || ''));
    if (!row) return null;
    const ext = ['jpg', 'png', 'gif', 'webp'].includes(String(row.extension)) ? row.extension : 'jpg';
    const file = path.join(root, 'data', 'stickers', `${row.id}.${ext}`);
    return fs.existsSync(file) ? { file, type: TYPES[ext] } : null;
  }
  if (api === 'asset') {
    const wanted = String(key || '');

    if (!wanted || wanted.includes('..') || path.isAbsolute(wanted)) return null;
    let item = null;
    try {
      const index = JSON.parse(fs.readFileSync(path.join(assetRoot, 'index.json'), 'utf8'));
      item = (index.items || []).find(entry => entry.file === wanted) || null;
    } catch { return null; }
    if (!item) return null;
    const abs = path.join(assetRoot, item.file);
    const ext = path.extname(abs).slice(1).toLowerCase();
    return fs.existsSync(abs) && TYPES[ext] ? { file: abs, type: TYPES[ext] } : null;
  }
  return null;
}