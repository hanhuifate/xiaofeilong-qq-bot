


const TYPES = new Set(['codex', 'agent2api', 'openai_compatible', 'deepseek']);


export function fallbackChain(cfg = {}) {
  const raw = cfg.llm?.fallback;
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const out = [];
  for (const entry of list) {
    const item = typeof entry === 'string' ? { type: entry } : (entry || {});
    const type = String(item.type || '').trim();
    if (!TYPES.has(type)) continue;
    const model = String(item.model || '').trim();

    if (out.some(x => x.type === type && x.model === model)) continue;
    out.push({ type, model,
      apiBase: String(item.apiBase || '').trim(),
      apiKeyEnv: String(item.apiKeyEnv || '').trim(),
      maxTokens: Number(item.maxTokens) || 0,
      supportsImages: item.supportsImages !== false,

      timeoutSeconds: Number(item.timeoutSeconds) || 0 });
  }
  return out;
}


export function withFallback({ primary, chain = [], build = null, onUsed = null } = {}) {
  if (!primary) throw Error('PRIMARY_REQUIRED');
  if (!chain.length || typeof build !== 'function') return primary;
  const wrapped = async (cfg, question, history = [], context = {}) => {
    let firstError;
    try {
      return await primary(cfg, question, history, context);
    } catch (error) {
      firstError = error;

      if (error?.message === 'MODEL_VISION_UNAVAILABLE') throw error;
    }
    for (let i = 0; i < chain.length; i++) {
      const spec = chain[i];


      if (Array.isArray(context?.images) && context.images.length && spec.supportsImages === false) {
        if (onUsed) {
          try { onUsed({ spec, index: i, ok: false, skipped: true, code: 'FALLBACK_NO_VISION' }); } catch {}
        }
        continue;
      }
      let call;
      try { call = build(spec, i); }
      catch (error) {

        if (onUsed) { try { onUsed({ spec, index: i, ok: false, error: String(error?.message || error).slice(0, 160) }); } catch {} }
        continue;
      }
      if (typeof call !== 'function') continue;
      try {
        const result = await call(cfg, question, history, context);
        if (onUsed) { try { onUsed({ spec, index: i, ok: true,
          model: spec.model || null, after: String(firstError?.message || '').slice(0, 120) }); } catch {} }
        return result;
      } catch (error) {
        if (onUsed) { try { onUsed({ spec, index: i, ok: false, error: String(error?.message || error).slice(0, 160) }); } catch {} }
      }
    }


    throw firstError;
  };


  for (const key of ['nativeTools', 'reset', 'steer']) {
    if (primary[key] !== undefined) wrapped[key] = primary[key];
  }
  wrapped.primary = primary;
  wrapped.chain = chain;
  return wrapped;
}
