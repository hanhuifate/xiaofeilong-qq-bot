


export const MOOD_LABELS = ['平静', '开心', '好奇', '兴奋', '黏人', '受挫', '烦躁', '得意', '担心', '累'];


export const MOOD_MAX_STEP = 30;


const ALIASES = {
  calm: '平静', neutral: '平静', ok: '平静',
  happy: '开心', glad: '开心', pleased: '开心',
  curious: '好奇', interested: '好奇',
  excited: '兴奋', thrilled: '兴奋',
  clingy: '黏人', attached: '黏人', affectionate: '黏人',
  frustrated: '受挫', defeated: '受挫', down: '受挫', sad: '受挫',
  annoyed: '烦躁', angry: '烦躁', irritated: '烦躁',
  proud: '得意', smug: '得意',
  worried: '担心', anxious: '担心',
  tired: '累', exhausted: '累', sleepy: '累'
};

const DEFAULT_LABEL = '平静';
const clean = value => String(value ?? '').trim();
const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
};


export function normalizeLabel(raw) {
  const text = clean(raw);
  if (!text) return '';
  if (MOOD_LABELS.includes(text)) return text;
  return ALIASES[text.toLowerCase()] || '';
}

export class MoodState {
  constructor(cfg = {}, options = {}) {
    this.settings = {


      halfLifeMinutes: 720,

      minIntensity: 8,

      maxHistory: 6,

      maxStep: MOOD_MAX_STEP,
      ...cfg.mood
    };
    this.store = options.store || null;
    this.fallback = new Map();
  }


  read(chat) {
    const key = String(chat || '');
    if (!key) return null;
    if (!this.store) return this.fallback.get(key) || null;
    try {
      const value = this.store.setting('mood', key);
      return value && typeof value === 'object' ? value : null;
    } catch {
      return null;
    }
  }

  write(chat, value) {
    const key = String(chat || '');
    if (!key) return false;
    if (!this.store) {
      this.fallback.set(key, value);
      return true;
    }
    try {
      this.store.setting('mood', key, value);
      return true;
    } catch {
      return false;
    }
  }


  note(chat, raw, at = Date.now()) {
    const rawLabel = typeof raw === 'string' ? raw : (raw?.label ?? raw?.mood ?? '');
    const label = normalizeLabel(rawLabel);

    if (!label) return this.read(chat) || null;

    if (label === DEFAULT_LABEL) {
      this.clear(chat);
      return null;
    }
    const reason = clean(raw?.reason).slice(0, 80);
    if (!reason) return this.read(chat) || null;
    const reported = clampInt(raw?.intensity, 0, 100, 0);
    if (reported <= 0) return this.read(chat) || null;


    const step = Math.max(1, Number(this.settings.maxStep) || MOOD_MAX_STEP);
    const base = this.get(chat, at);
    const intensity = base && base.label === label
      ? clampInt(Math.max(base.intensity - step, Math.min(reported, base.intensity + step)), 1, 100, base.intensity)
      : clampInt(Math.min(reported, step), 1, 100, 1);
    const previous = this.read(chat);
    const history = Array.isArray(previous?.history) ? previous.history.slice(-this.settings.maxHistory + 1) : [];

    if (previous?.label && previous.label !== DEFAULT_LABEL) {
      history.push({ label: previous.label, intensity: Number(previous.intensity) || 0,
        reason: clean(previous.reason), at: Number(previous.at) || at });
    }
    const record = { label, intensity, reason, at, history };
    this.write(chat, record);
    return record;
  }

  clear(chat) {
    const key = String(chat || '');
    if (!key) return;
    if (!this.store) {
      this.fallback.delete(key);
      return;
    }
    try {
      this.store.setting('mood', key, null);
    } catch {                   }
  }


  get(chat, now = Date.now()) {
    const record = this.read(chat);
    if (!record?.label || record.label === DEFAULT_LABEL) return null;
    const at = Number(record.at) || 0;
    const ageMinutes = Math.max(0, (now - at) / 60000);
    const halfLife = Math.max(1, Number(this.settings.halfLifeMinutes) || 720);
    const decayed = (Number(record.intensity) || 0) * Math.pow(0.5, ageMinutes / halfLife);
    const intensity = Math.round(decayed);
    if (intensity < (Number(this.settings.minIntensity) || 8)) return null;
    return { label: record.label, intensity, reason: clean(record.reason), at, ageMinutes: Math.round(ageMinutes) };
  }


  describe(chat, now = Date.now()) {
    const current = this.get(chat, now);
    if (!current) return '';
    const age = current.ageMinutes;


    const halfLife = Math.max(1, Number(this.settings.halfLifeMinutes) || 720);
    const fade = age < Math.min(10, halfLife / 4) ? '还没过去'
      : age < halfLife ? '淡了一些，但还在'
        : '已经快过去了';
    const because = current.reason ? `，因为${current.reason}` : '';
    return `你现在有点${current.label}（${current.intensity}/100，${age} 分钟前${because}，${fade}）。`;
  }


  view(chat, now = Date.now()) {
    const raw = this.read(chat);
    return { raw: raw ? { ...raw } : null, current: this.get(chat, now) };
  }


  list(chats = [], now = Date.now()) {
    const out = [];
    for (const chat of chats) {
      const key = String(chat || '');
      if (!key) continue;
      const view = this.view(key, now);
      if (!view.raw) continue;
      out.push({ chat: key,
        label: view.current?.label || view.raw.label || '',
        intensity: view.current ? view.current.intensity : null,
        ageMinutes: view.current ? view.current.ageMinutes : null,
        reason: String(view.raw.reason || ''),
        stale: !view.current });
    }
    return out;
  }
}
