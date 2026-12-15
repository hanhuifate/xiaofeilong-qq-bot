
function isRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const {id, role, text} = value;
  if (typeof id !== 'string' || typeof text !== 'string' || !['user','assistant','system'].includes(role)) return false;
  if (!new RegExp(`^(?:[^:\\s]+:){2,3}${role}$`).test(id)) return false;
  return ['at','user','speaker','replyToUser','addressedToOthers','audience'].filter(key => Object.hasOwn(value,key)).length >= 2;
}

export function isInternalRecordDump(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length > 100000 || !/^[\[{]/.test(text)) return false;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return false; }
  const records = items => Array.isArray(items) && items.length > 0 && items.every(isRecord);
  if (Array.isArray(parsed)) return records(parsed);
  return isRecord(parsed) || !!parsed && typeof parsed === 'object' &&
    ['recentMessages','messages'].some(key => records(parsed[key]));
}
