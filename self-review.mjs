


import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';


export function realExperience(root) {
  const file = path.join(root, 'data', 'bot.sqlite3');
  if (!fs.existsSync(file)) return { videos: [], activities: [], kindTotals: [], note: '本机还没有 B 站记录' };
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const videos = db.prepare("SELECT bvid,title,owner FROM bili_videos WHERE status='active' ORDER BY fetched_at DESC LIMIT 12").all();
    const activities = db.prepare('SELECT kind,bvid,title,detail,at FROM bili_activity ORDER BY at DESC LIMIT 20').all();
    const kinds = db.prepare('SELECT kind,COUNT(*) n FROM bili_activity GROUP BY kind').all();
    return {
      videos: videos.map(v => ({ bvid: v.bvid, title: v.title, owner: v.owner })),
      activities: activities.map(a => ({ kind: a.kind, title: a.title || '', detail: a.detail || '' })),
      kindTotals: kinds.map(k => `${k.kind}×${k.n}`)
    };
  } catch (error) {
    return { videos: [], activities: [], kindTotals: [], note: '读取失败：' + error.message };
  } finally {
    try { db?.close(); } catch {}
  }
}

const INSTRUCTIONS = `你现在要整理自己：你是谁、你喜欢什么、你最近想试什么。

这不是给别人看的自我介绍表演，是你自己的一份私人档案。写下来之后，聊天里的你会按它说话，B 站挑视频也会按它挑。

你可以改：自我描述、兴趣（长期喜欢 / 想试试 / 不感兴趣）、最近想探索、以及你自己的屏蔽偏好。
你不能改：权限、预算、隐私规则、发送去重。它们不在这份档案里。

写的时候注意几件事：
- 下面"旧初始值"里的词只是当初填进去的默认值，不是你的真实爱好。可以保留确实还感兴趣的，也可以全换掉；没有标准答案。
- 兴趣来源要诚实：source=self 是你现在的选择；source=experience 表示你确实经历过，必须给 evidence（例如"10-30 刷过 BV1cSYb6ME8C"）。只有"想试试"就写 kind=try，不要写成"我早就在关注"。
- 你手上的真实记录很少：下面列的是你真实刷过的视频。如果说不清自己喜欢什么，就少写几条、写"想试试"，不要为了填满而编。
- 屏蔽偏好里 source=owner 的是主人定的边界，你不能删；source=unknown 的是来源没记录的旧值，你可以重新判断。
- 想几条就几条，不要凑数，也不要照抄我给你的词。

只输出一个 JSON 对象，不要解释、不要代码块：
{
  "selfDescription": "两三句，第一人称，写你怎么看自己、在意什么、说话什么调子",
  "interests": [{"text":"简短词","kind":"long_term|try|dislike","source":"self|experience","note":"为什么","evidence":"只有 experience 才填"}],
  "exploration": [{"text":"想试试什么","why":"为什么想试"}],
  "blocks": [{"text":"不想碰的内容","source":"self|owner|unknown","note":"为什么"}],
  "reason": "这次调整的原因，一句话"
}`;

export function buildSelfReviewInput(root, state, { experience = null } = {}) {
  const profile = state.effective();
  const exp = experience || realExperience(root);
  const lines = [INSTRUCTIONS, '', '--- 你现在的档案 ---', `名字：${profile.identity.name}`];
  lines.push(`自我描述：${profile.identity.selfDescription || '（还没有写过）'}`);
  if (profile.expression.habits.length) lines.push(`表达习惯：${profile.expression.habits.slice(0, 6).join('；')}`);
  if (profile.interests.longTerm.length) {
    lines.push('当前"长期喜欢"：' + profile.interests.longTerm.map(x => `${x.text}（来源 ${x.source}）`).join('、'));
  }
  if (profile.interests.try.length) lines.push('当前"想试试"：' + profile.interests.try.map(x => x.text).join('、'));
  if (profile.interests.dislike.length) lines.push('当前"不感兴趣"：' + profile.interests.dislike.map(x => x.text).join('、'));
  const blocks = state.read().blocks;
  if (blocks.length) lines.push('当前屏蔽：' + blocks.map(b => `${b.text}（来源 ${b.source}）`).join('、'));

  lines.push('', '--- 你真实的 B 站经历（只读记录，不代表你喜欢） ---');
  if (exp.videos?.length) for (const v of exp.videos) lines.push(`· ${v.title}｜UP ${v.owner}｜${v.bvid}`);
  else lines.push('（本机还没有抓过视频）');
  if (exp.activities?.length) {
    lines.push('最近动作：' + exp.activities.slice(0, 10)
      .map(a => `${a.kind}${a.title ? '「' + String(a.title).slice(0, 20) + '」' : ''}`).join('、'));
  }
  if (exp.kindTotals?.length) lines.push('动作统计：' + exp.kindTotals.join('、'));
  if (exp.note) lines.push('备注：' + exp.note);
  lines.push('', '--- 现在的日期 ---', new Date().toISOString().slice(0, 10) + '（北京时间）');
  return lines.join('\n');
}

export function parseSelfReview(text) {
  const raw = String(text || '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw Error('REPLY_NOT_JSON');
  return JSON.parse(raw.slice(start, end + 1));
}


export async function applySelfReview(state, parsed, { by = 'self' } = {}) {
  const interests = (Array.isArray(parsed?.interests) ? parsed.interests : []).map(item => ({
    text: item?.text,
    kind: item?.kind || 'long_term',
    source: item?.source === 'experience' ? 'experience' : 'self',
    note: item?.note || '',
    ...(item?.evidence ? { evidence: item.evidence } : {})
  }));
  const blocks = (Array.isArray(parsed?.blocks) ? parsed.blocks : []).map(item => ({
    text: item?.text,
    source: ['owner', 'unknown', 'self'].includes(item?.source) ? item.source : 'self',
    note: item?.note || ''
  }));
  const patch = {
    selfDescription: parsed?.selfDescription,
    interests,
    exploration: Array.isArray(parsed?.exploration) ? parsed.exploration : [],
    review: true
  };

  if (blocks.length) patch.blocks = blocks;
  return state.update(patch, { by, reason: String(parsed?.reason || '自己整理一次').slice(0, 200) });
}


export async function runSelfReview({ root, cfg, state, SessionsClass, model = null, reasoning = null }) {
  const input = buildSelfReviewInput(root, state);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-selfreview-'));
  const sessions = new SessionsClass(cfg, root, () => '', {
    unified: true, webSearch: false, canSearch: () => false,
    file: path.join(tmp, 'sessions.json')
  });
  let answer;
  try {
    answer = await sessions.answer(cfg, input, [], { chatKey: 'probe-self-review' });
  } finally {
    try { sessions.close(); } catch {}
  }
  const text = String(answer?.text || '');
  const parsed = parseSelfReview(text);
  const saved = await applySelfReview(state, parsed, { by: 'self' });
  return { ok: true, saved, raw: text, usage: answer?.usage || null, model: model || cfg.model, reasoning: reasoning || cfg.reasoningEffort };
}
