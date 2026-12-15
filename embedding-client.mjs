import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));


export function loopbackBase(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw new Error('EMBEDDING_URL_REJECTED'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new Error('EMBEDDING_URL_REJECTED');
  return url.origin;
}

export function embeddingToken(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('EMBEDDING_TOKEN_INVALID');
  return token;
}


export class EmbeddingClient {
  constructor(cfg, options = {}) {
    const settings = cfg.memory?.embedding || {};
    this.base = loopbackBase(options.baseUrl || settings.baseUrl || 'http://127.0.0.1:9882');
    this.model = String(options.model || settings.model || 'Qwen/Qwen3-Embedding-0.6B');
    this.dimensions = Number(options.dimensions || settings.dimensions) || 1024;
    this.timeoutMs = Math.max(2000, Number(options.timeoutMs || settings.timeoutSeconds * 1000) || 30000);
    this.tokenFile = options.tokenFile || path.join(root, 'data', 'embedding-token.txt');
    this.fetcher = options.fetcher || fetch;
    this.lastError = null;
  }
  headers() {
    return { Authorization: 'Bearer ' + embeddingToken(this.tokenFile), 'Content-Type': 'application/json' };
  }
  async health() {
    try {
      const response = await this.fetcher(this.base + '/health', { headers: this.headers(), signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('EMBEDDING_HEALTH_' + response.status);
      return await response.json();
    } catch (error) {
      this.lastError = error.message || 'EMBEDDING_UNAVAILABLE';
      throw new Error(this.lastError);
    }
  }

  async embed(texts, { instruction = '' } = {}) {
    const input = (Array.isArray(texts) ? texts : []).map(text => String(text || '').slice(0, 4000));
    if (!input.length) return { vectors: [], dimensions: this.dimensions, model: this.model, device: null, revision: '' };
    if (input.length > 64) throw new Error('EMBEDDING_BATCH_TOO_LARGE');
    let response;
    try {
      response = await this.fetcher(this.base + '/embed', { method: 'POST', headers: this.headers(),
        body: JSON.stringify({ texts: input, instruction }), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      this.lastError = error.name === 'TimeoutError' || error.name === 'AbortError' ? 'EMBEDDING_TIMEOUT' : 'EMBEDDING_UNAVAILABLE';
      throw new Error(this.lastError);
    }
    if (!response.ok) {


      let reason = '';
      try { reason = String((await response.json())?.error || '').replace(/\s+/g, ' ').trim(); } catch {}
      this.lastError = 'EMBEDDING_HTTP_' + response.status + (reason ? ':' + reason.slice(0, 60) : '');
      throw new Error(this.lastError);
    }
    let body;
    try { body = await response.json(); } catch { throw new Error('EMBEDDING_BAD_RESPONSE'); }
    if (!Array.isArray(body.vectors) || body.vectors.length !== input.length) throw new Error('EMBEDDING_BAD_RESPONSE');
    const dimensions = Number(body.dimensions) || 0;
    if (dimensions !== this.dimensions) throw new Error('EMBEDDING_DIMENSION_MISMATCH');
    for (const vector of body.vectors) {
      if (!Array.isArray(vector) || vector.length !== dimensions || vector.some(x => !Number.isFinite(x))) {
        throw new Error('EMBEDDING_BAD_VECTOR');
      }
    }
    this.lastError = null;
    return { vectors: body.vectors, dimensions, model: body.model || this.model,
      device: body.device || null, revision: String(body.revision || '') };
  }
}
