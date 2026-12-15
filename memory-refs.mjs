


const pad = n => String(n).padStart(2, '0');


export function buildRefs(messages) {
  const byRef = new Map();
  const userRefOf = new Map();
  const userByRef = new Map();
  const lines = [];
  let m = 0, u = 0;
  for (const row of messages || []) {
    if (!row || typeof row !== 'object') continue;
    const mRef = 'M' + pad(++m);
    byRef.set(mRef, row);
    let uRef = '';
    if (row.role === 'user') {
      const qq = String(row.user || '');

      if (qq) {
        if (!userRefOf.has(qq)) {
          const next = 'U' + pad(++u);
          userRefOf.set(qq, next);
          userByRef.set(next, qq);
        }
        uRef = userRefOf.get(qq);
      }
    }
    lines.push({ ref: mRef, userRef: uRef, row });
  }
  return {
    size: byRef.size,
    lines,

    sourceId(value) {
      const key = String(value || '').trim();
      if (!key) return '';
      const hit = byRef.get(key);
      if (hit) return String(hit.id || '');

      for (const row of byRef.values()) if (String(row.id) === key) return key;
      return '';
    },

    userId(value) {
      const key = String(value || '').trim();
      if (!key) return '';
      if (userByRef.has(key)) return userByRef.get(key);
      return /^\d{5,12}$/.test(key) && userRefOf.has(key) ? key : '';
    },
    speakerOf(ref) { return userByRef.get(String(ref || '').trim()) || ''; },
    refForUser(qq) { return userRefOf.get(String(qq || '')) || ''; },

    render(row) {
      const line = lines.find(x => x.row === row);
      const who = row.role === 'user' ? (line?.userRef || 'U?') : '机器人';
      const speaker = row.role === 'user' ? (row.speaker || row.user || '群友') : '机器人';
      return `${line?.ref || 'M?'} ${who}${row.role === 'user' ? '(' + speaker + ')' : ''}`;
    }
  };
}


export function applyRefs(items, refs) {
  if (!Array.isArray(items) || !refs) return [];
  return items.map(item => {
    if (!item || typeof item !== 'object') return item;
    const rawIds = Array.isArray(item.sourceIds) ? item.sourceIds : [];
    const sourceIds = [...new Set(rawIds.map(id => refs.sourceId(id)).filter(Boolean))];
    const userId = refs.userId(item.userId);
    return { ...item, sourceIds, userId };
  });
}
