import fs from 'node:fs';
import path from 'node:path';


export const OWNER_ACCOUNT_NAME = "";
export const OWNER_CANDIDATE_MID = "";

export const OWNER_ACCOUNT_FILE = 'bili-owner.json';

const normalize = value => String(value || '').replace(/\s+/g, '').toLowerCase();

export function ownerAccountPath(root) {
  return path.join(String(root || '.'), 'data', OWNER_ACCOUNT_FILE);
}


export function loadOwnerAccount(root) {
  const file = ownerAccountPath(root);
  const fallback = {
    name: OWNER_ACCOUNT_NAME,

    mid: '',
    candidateMid: OWNER_CANDIDATE_MID,
    verified: false, verifiedBy: '', verifiedAt: 0,
    note: '主人账号尚未通过真实接口核实，暂不 @、不私信'
  };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const name = String(raw.name || fallback.name);
    const mid = String(raw.mid || '');
    const verified = raw.verified === true && /^\d{3,}$/.test(mid);
    return {
      name, mid: verified ? mid : '',
      candidateMid: String(raw.candidateMid || fallback.candidateMid),
      verified, verifiedBy: String(raw.verifiedBy || ''), verifiedAt: Number(raw.verifiedAt) || 0,
      note: String(raw.note || (verified ? '' : fallback.note))
    };
  } catch {
    return fallback;
  }
}

export function saveOwnerAccount(root, value = {}) {
  const file = ownerAccountPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const merged = { ...value, updatedAt: Date.now() };
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return merged;
}


export async function verifyOwnerAccount(client, { root, mid = OWNER_CANDIDATE_MID, name = OWNER_ACCOUNT_NAME } = {}) {
  if (!client || typeof client.profile !== 'function') throw Error('BILI_CLIENT_UNAVAILABLE');
  if (!/^\d{3,}$/.test(String(mid || '')) || !String(name || '').trim()) throw Error('BILI_OWNER_NOT_CONFIGURED');
  const data = await client.profile({ mid });
  const realMid = String(data?.mid || '');
  const realName = String(data?.name || '');
  if (!/^\d{3,}$/.test(realMid)) throw Error('OWNER_MID_UNVERIFIED: 接口没有返回 UID');
  if (normalize(realName) !== normalize(name)) {

    return {
      verified: false, mid: '', name,
      detail: `UID ${realMid} 现在的名字是「${realName}」，和「${name}」不一致，没有绑定。`,
      candidate: { mid: realMid, name: realName }
    };
  }
  const account = saveOwnerAccount(root, {
    name: realName, mid: realMid, candidateMid: String(mid), verified: true,
    verifiedBy: 'api.bilibili.com/x/web-interface/card', verifiedAt: Date.now(), note: ''
  });
  return { verified: true, mid: realMid, name: realName, account, detail: `已核实：${realName}（UID ${realMid}）` };
}


export function mentionOf(account) {
  if (!account?.verified || !/^\d{3,}$/.test(String(account.mid || ''))) return null;
  return { mid: String(account.mid), name: String(account.name), text: `@${account.name} ` };
}


export function canMention(account) {
  return !!mentionOf(account);
}
