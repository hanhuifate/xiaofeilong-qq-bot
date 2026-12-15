


const clamp = (value, min, max, fallback) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
};


export function normalizeToolBudget(raw = {}) {
  const warnings = [];
  const source = raw && typeof raw === 'object' ? raw : {};
  for (const key of Object.keys(source)) {
    if (!['read', 'write', 'total', 'silentStreak'].includes(key)) warnings.push(`performance.toolBudget.${key} 不是已知字段`);
  }
  const read = clamp(source.read, 2, 60, 10);
  const write = clamp(source.write, 2, 60, 10);

  const total = clamp(source.total, read + write, 200, Math.max(26, read + write));
  return { read, write, total, silentStreak: clamp(source.silentStreak, 1, 20, 4), warnings };
}


export function normalizeBiliAudio(raw = {}) {
  const warnings = [];
  const source = raw && typeof raw === 'object' ? raw : {};
  const known = ['pythonPath', 'modelDir', 'device', 'compute', 'cudaLibDir', 'cacheDir',
    'maxQueue', 'timeoutSeconds', 'maxFiles', 'hear'];
  for (const key of Object.keys(source)) {
    if (!known.includes(key)) warnings.push(`bili.audio.${key} 不是已知字段`);
  }
  const device = source.device === 'cpu' ? 'cpu' : 'cuda';
  const hearSource = source.hear && typeof source.hear === 'object' ? source.hear : {};
  for (const key of Object.keys(hearSource)) {
    if (!['enabled', 'pythonPath', 'modelDir', 'device', 'quant', 'maxQueue', 'timeoutSeconds', 'idleUnloadMs'].includes(key)) {
      warnings.push(`bili.audio.hear.${key} 不是已知字段`);
    }
  }
  const hearDevice = hearSource.device === 'cpu' ? 'cpu' : device;
  const quant = ['4bit', '8bit', 'none'].includes(hearSource.quant) ? hearSource.quant : '4bit';
  return {
    pythonPath: String(source.pythonPath || ''),
    modelDir: String(source.modelDir || ''),
    device,
    compute: String(source.compute || (device === 'cuda' ? 'float16' : 'int8')),
    cudaLibDir: String(source.cudaLibDir || ''),
    cacheDir: String(source.cacheDir || ''),
    maxQueue: clamp(source.maxQueue, 1, 16, 4),
    timeoutSeconds: clamp(source.timeoutSeconds, 20, 900, 180),
    maxFiles: clamp(source.maxFiles, 20, 5000, 240),
    hear: {

      enabled: hearSource.enabled !== false && !!String(hearSource.modelDir || ''),

      pythonPath: String(hearSource.pythonPath || ''),
      modelDir: String(hearSource.modelDir || ''),
      device: hearDevice,
      quant,
      maxQueue: clamp(hearSource.maxQueue, 1, 4, 2),
      timeoutSeconds: clamp(hearSource.timeoutSeconds, 30, 1200, 240),

      idleUnloadMs: clamp(hearSource.idleUnloadMs, 60000, 6 * 3600000, 900000)
    },
    warnings
  };
}


export function applyAudioDefaults(cfg = {}) {
  cfg.performance = cfg.performance || {};
  cfg.performance.toolBudget = normalizeToolBudget(cfg.performance.toolBudget);
  cfg.bili = cfg.bili || {};
  cfg.bili.audio = normalizeBiliAudio(cfg.bili.audio);
  return { warnings: [...cfg.performance.toolBudget.warnings, ...cfg.bili.audio.warnings] };
}
