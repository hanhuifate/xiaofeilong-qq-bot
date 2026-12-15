


import fs from 'node:fs';
import path from 'node:path';


export async function adoptFrames({
  root, bvid = '', title = '', paths = [], frames = [], tags = [], reason = '',
  mark = '精选', apply = true, libraryRoot = null
} = {}) {
  const libRoot = libraryRoot || root;
  if (!libRoot) return {ok: false, code: 'FRAME_INTAKE_NO_ROOT'};
  const {addItem, readIndex, writeIndex, tagsFromText, normalizeTags, TAG_MARKERS} =
    await import('./asset-library.mjs');

  const srcDir = path.join(root || '', 'data', 'bili-frames');
  const titleTags = title ? tagsFromText(title) : [];
  const {tags: herTags, unknown} = normalizeTags(tags);
  const added = [];
  const deduped = [];
  const missing = [];

  const finish = new Map();

  for (const [index, file] of (Array.isArray(paths) ? paths : []).entries()) {
    const src = path.isAbsolute(String(file || '')) ? String(file) : path.join(srcDir, path.basename(String(file || '')));
    if (!fs.existsSync(src)) { missing.push(String(file)); continue; }
    const name = path.basename(src);
    const seconds = Number(frames?.[index]?.at);
    const fromBits = [
      `图库抽帧 ${bvid || '(无号)'}${Number.isFinite(seconds) ? ` 第${seconds}秒` : ''}`,
      title ? `视频《${title}》` : '',
      titleTags.length ? `（标签由标题推得）` : '',
      reason ? `她留它是因为：${String(reason).slice(0, 60)}` : ''
    ].filter(Boolean);

    const rel = `frames/${name}`;
    const abs = path.join(libRoot, rel);
    if (apply) {
      try {
        fs.mkdirSync(path.dirname(abs), {recursive: true});
        if (!fs.existsSync(abs)) fs.copyFileSync(src, abs);
      } catch (error) {
        missing.push(`${name}（复制失败：${String(error?.message || error).slice(0, 60)}）`);
        continue;
      }
    }
    const r = addItem({file: rel, source: 'frames', tags: [...titleTags, ...herTags],
      from: fromBits.join(' '), root: libRoot});
    if (!r.ok) { missing.push(name); continue; }
    (r.deduped ? deduped : added).push({file: rel, tags: [...titleTags, ...herTags], at: seconds});
    finish.set(rel, {mark, reason});
  }

  if (apply && finish.size) {


    try {
      const idx = readIndex(libRoot);
      let changed = 0;
      for (const item of idx.items) {
        const extra = finish.get(item.file);
        if (!extra) continue;
        if (extra.mark && TAG_MARKERS.includes(extra.mark)) {
          const marks = new Set(item.marks || []);
          if (!marks.has(extra.mark)) { marks.add(extra.mark); item.marks = [...marks]; changed++; }
        }
        if (extra.reason && item.keepReason !== String(extra.reason).slice(0, 160)) {
          item.keepReason = String(extra.reason).slice(0, 160); changed++;
        }
      }
      if (changed) writeIndex(idx, libRoot);
    } catch {                  }
  }

  return {ok: true, code: added.length ? 'FRAME_INTAKE_ADDED' : 'FRAME_INTAKE_DEDUPED',
    added, deduped, missing, titleTags, tags: herTags, unknown,
    addedCount: added.length, dedupedCount: deduped.length,
    note: `收进库 ${added.length} 张${deduped.length ? `（另有 ${deduped.length} 张库里已有）` : ''}`
      + (missing.length ? `，${missing.length} 张没弄成` : '')};
}


export async function adoptLikedFrames({root, libraryRoot, videoMemory, bvid, title = '',
  reason = '', mark = '精选', at = [], count = 3, frames = null, fetchFrames = null} = {}) {


  const libRoot = libraryRoot || (await import('./asset-library.mjs')).DEFAULT_LIBRARY_ROOT;
  if (!videoMemory?.assetsForBvid) return {ok: false, code: 'FRAME_INTAKE_NO_MEMORY'};
  let shots = [];
  try { shots = videoMemory.assetsForBvid(bvid) || []; } catch { shots = []; }

  shots = shots.filter(x => x.kind === 'frame' && x.path && fs.existsSync(x.path));
  if (!shots.length) return {ok: false, code: 'FRAME_INTAKE_NO_FRAMES',
    note: '这个视频还没抽过帧，入库前先抽一次（不替她多抽一遍省流量）'};

  if (Array.isArray(at) && at.length) {
    shots = at.map(sec => shots.reduce((best, cur) =>
      Math.abs(Number(cur.at) - Number(sec)) < Math.abs(Number(best.at) - Number(sec)) ? cur : best, shots[0]))
      .filter(Boolean);
  }
  shots = shots.slice(0, Math.max(1, Number(count) || 3));
  return adoptFrames({root, libraryRoot: libRoot, bvid, title, tags: [],
    reason: reason || `她点赞了《${title || bvid}》`, mark,
    paths: shots.map(x => x.path), frames: shots.map(x => ({at: x.at}))});
}