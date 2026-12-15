import fs from 'node:fs';
import path from 'node:path';


export const THRESHOLDS = {
  cacheHitRate: 0.7,
  latencyP90Ms: 25_000,
  uncertainRate: 0.01,
  extractFailures: 5,
  onlineMaxAgeMs: 10 * 60_000
};

const DAY = 86_400_000;

function ratio(hit, total) {
  return total > 0 ? hit / total : null;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[at];
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function verdict(value, limit, compare = 'gte') {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  return compare === 'gte' ? value >= limit : value <= limit;
}


export function cacheMetric(db, {now = Date.now(), days = 7, recent = 20} = {}) {
  let rows = [];
  try {
    rows = db.prepare(`SELECT input_tokens, cached_tokens, data FROM model_usage WHERE at >= ? ORDER BY at DESC LIMIT ?`)
      .all(now - days * DAY, recent);
  } catch {
    return {value: null, threshold: THRESHOLDS.cacheHitRate, ok: null, note: 'model_usage 不可读'};
  }


  let skipped = 0;
  const used = rows.filter(row => {
    let data = row.data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
    if (data && typeof data === 'object' && data.estimated === true) { skipped += 1; return false; }
    return true;
  });
  const sum = key => used.reduce((total, row) => total + (Number(row[key]) || 0), 0);
  const value = ratio(sum('cached_tokens'), sum('input_tokens'));
  const note = skipped ? `最近 ${used.length} 次请求（跳过 ${skipped} 条估算）` : `最近 ${used.length} 次请求`;
  return {value, threshold: THRESHOLDS.cacheHitRate, ok: verdict(value, THRESHOLDS.cacheHitRate, 'gte'), note};
}


export function latencyMetric(root, {limit = 100, p = 0.9} = {}) {
  const file = path.join(root, 'logs', 'latency.jsonl');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return {value: null, threshold: THRESHOLDS.latencyP90Ms, ok: null, note: '还没有延迟日志'};
  }
  const values = [];


  for (const line of text.split('\n').filter(l => l.trim()).slice(-limit)) {
    try {
      const row = JSON.parse(line);
      const ms = Number(row.totalMs);
      if (Number.isFinite(ms) && ms > 0) values.push(ms);
    } catch {}
  }
  const value = percentile(values, p);
  return {value, threshold: THRESHOLDS.latencyP90Ms, ok: verdict(value, THRESHOLDS.latencyP90Ms, 'lte'), note: `${values.length} 条样本`};
}


export function deliveryMetric(db, {now = Date.now(), days = 7} = {}) {
  let rows = [];
  try {
    rows = db.prepare("SELECT status, COUNT(*) AS n FROM delivery_intents WHERE created_at >= ? AND status IN ('accepted','uncertain') GROUP BY status").all(now - days * DAY);
  } catch {
    return {value: null, threshold: THRESHOLDS.uncertainRate, ok: null, note: 'delivery_intents 不可读'};
  }
  const count = status => Number(rows.find(row => row.status === status)?.n) || 0;
  const accepted = count('accepted');
  const uncertain = count('uncertain');
  const value = ratio(uncertain, accepted + uncertain);
  return {value, threshold: THRESHOLDS.uncertainRate, ok: verdict(value, THRESHOLDS.uncertainRate, 'lte'), note: `${uncertain}/${accepted + uncertain}`, accepted, uncertain};
}


export function extractMetric(db, {now = Date.now()} = {}) {
  let failures = 0;
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM bot_audit WHERE action = 'memory_extract_failed' AND at >= ?").get(now - DAY);
    failures = Number(row?.n) || 0;
  } catch {
    return {value: null, threshold: THRESHOLDS.extractFailures, ok: null, note: 'bot_audit 不可读'};
  }
  return {value: failures, threshold: THRESHOLDS.extractFailures, ok: verdict(failures, THRESHOLDS.extractFailures, 'lte'), note: '24 小时'};
}


export function onlineMetric(root, {now = Date.now()} = {}) {
  const status = readJson(path.join(root, 'status.json'));
  if (!status) return {value: null, threshold: THRESHOLDS.onlineMaxAgeMs, ok: null, note: 'status.json 不可读'};
  const online = status.qqOnline === true;
  const beat = Date.parse(status.updatedAt || status.startedAt || '') || 0;
  const age = beat ? now - beat : null;
  const fresh = age === null ? null : age <= THRESHOLDS.onlineMaxAgeMs;
  return {value: online ? 1 : 0, threshold: THRESHOLDS.onlineMaxAgeMs, ok: online && fresh !== false ? true : false, note: online ? '在线' : '离线', ageMs: age};
}

export function collect({db, root, now = Date.now(), days = 7} = {}) {
  const metrics = {
    cache: cacheMetric(db, {now, days}),
    latency: latencyMetric(root),
    delivery: deliveryMetric(db, {now, days}),
    extract: extractMetric(db, {now}),
    online: onlineMetric(root, {now})
  };
  const known = Object.values(metrics).filter(item => item.ok !== null);
  const bad = Object.entries(metrics).filter(([, item]) => item.ok === false).map(([key]) => key);
  return {at: new Date(now).toISOString(), ok: bad.length === 0, known: known.length, metrics, bad};
}

const NAMES = {cache: '缓存命中', latency: '响应 p90', delivery: '投递不确定', extract: '记忆抽取失败', online: 'QQ 在线'};

function fmt(key, item) {
  if (item.value === null) return `${NAMES[key]} 无数据`;
  if (key === 'cache') return `${NAMES[key]} ${(item.value * 100).toFixed(1)}%（要≥${(item.threshold * 100).toFixed(0)}%）`;
  if (key === 'latency') return `${NAMES[key]} ${(item.value / 1000).toFixed(1)}s（要≤${item.threshold / 1000}s）`;
  if (key === 'delivery') return `${NAMES[key]} ${(item.value * 100).toFixed(2)}%（${item.note}）`;
  if (key === 'extract') return `${NAMES[key]} ${item.value} 次`;
  return `${NAMES[key]} ${item.note}`;
}


export function line(report) {
  const order = report.bad.length ? report.bad : Object.keys(report.metrics);
  return order.map(key => fmt(key, report.metrics[key])).join('；');
}

async function main(argv) {
  const {DatabaseSync} = await import('node:sqlite');
  const root = process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : process.cwd();
  const db = new DatabaseSync(path.join(root, 'data', 'bot.sqlite3'), {readOnly: true});
  const report = collect({db, root});
  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const [key, item] of Object.entries(report.metrics)) {
      const flag = item.ok === null ? '·' : item.ok ? '✓' : '✗';
      console.log(`${flag} ${fmt(key, item)}`);
    }
    console.log(report.ok ? '五条都正常。' : `要看的：${report.bad.join('、')}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error?.message || error);
    process.exitCode = 2;
  });
}
