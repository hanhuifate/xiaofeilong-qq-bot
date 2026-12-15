


import fs from 'node:fs';
import path from 'node:path';
import { Agent2ApiCatalog, a2aVision, gatewayKey, normalizeBase, A2A_DEFAULT_BASE, A2A_DEFAULT_MODEL } from './agent2api.mjs';


export const MODEL_NAME = /^[A-Za-z0-9._:\/-]{1,120}$/;


export const VISION_PREFERENCE = ['deepseek-v4.1-flash', 'glm-5.3-flashx'];


export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const clean = value => String(value == null ? '' : value).trim();

export class ModelSwitcher {


  constructor({ root = '', cfg = {}, status = null, update = () => {}, persist = null, catalog = null, now = () => Date.now() } = {}) {
    this.root = root;
    this.cfg = cfg;
    this.status = status;
    this.update = update;
    this.persist = persist;
    this.catalog = catalog || (({ baseUrl, key }) => new Agent2ApiCatalog({ baseUrl, key }));
    this.now = now;
    this.switching = false;
  }


  current() {
    const llm = this.cfg?.llm || {};
    const model = clean(llm.model || this.cfg?.model);
    return {
      model,
      type: clean(llm.type),
      apiBase: clean(llm.apiBase) || A2A_DEFAULT_BASE,
      supportsImages: a2aVision(model, null),

      live: clean(llm.type) === 'agent2api'
    };
  }


  async candidates({ fresh = true } = {}) {
    const llm = this.cfg?.llm || {};
    const key = gatewayKey({ settings: { type: 'agent2api', apiKeyEnv: llm.apiKeyEnv, apiKeyFile: llm.apiKeyFile } }).key;
    if (!key) throw Error('A2A_KEY_MISSING');
    const baseUrl = normalizeBase(llm.apiBase || A2A_DEFAULT_BASE);
    const list = await this.catalog({ baseUrl, key }).list({ fresh });
    return (Array.isArray(list) ? list : []).map(item => ({
      id: clean(item?.id),
      kind: clean(item?.kind) || 'chat',
      supportsImages: a2aVision(clean(item?.id), item)
    })).filter(item => item.id);
  }


  async resolve(model) {
    const want = clean(model);
    if (!MODEL_NAME.test(want)) throw Error('MODEL_NAME_INVALID');


    if (want.includes('..') || want.startsWith('.') || want.startsWith('/')) throw Error('MODEL_NAME_INVALID');
    const list = await this.candidates({ fresh: true });
    const hit = list.find(item => item.id.toLowerCase() === want.toLowerCase());
    if (!hit) throw Error(`MODEL_NOT_IN_CATALOG:${want}`);
    return hit;
  }


  async switchTo(model, { reason = 'self' } = {}) {
    if (!this.persist) throw Error('MODEL_SWITCH_UNAVAILABLE');
    if (this.switching) throw Error('MODEL_SWITCH_BUSY');
    this.switching = true;
    try {
      const before = this.current();
      const want = clean(model);
      if (want.toLowerCase() === 'gpt-6-luna') {
        const saved = await this.persist({ backend: 'codex', model: 'gpt-6-luna',
          reasoningEffort: EFFORTS.includes(clean(this.cfg?.reasoningEffort)) ? clean(this.cfg.reasoningEffort) : undefined });
        const record = { at: this.now(), from: before.model, to: 'gpt-6-luna',
          reason: clean(reason) || 'self', supportsImages: true, live: false };
        this.update({ lastModelSwitch: record });
        if (this.status) this.status.lastModelSwitch = record;
        return { ok: true, ...record, changed: before.model !== 'gpt-6-luna',
          before, saved: saved || null, pendingRestart: true };
      }
      const hit = await this.resolve(model);
      const llm = this.cfg?.llm || {};
      const saved = await this.persist({
        backend: 'agent2api',
        model: hit.id,


        reasoningEffort: EFFORTS.includes(clean(this.cfg?.reasoningEffort)) ? clean(this.cfg.reasoningEffort) : undefined,
        apiBase: normalizeBase(llm.apiBase || A2A_DEFAULT_BASE),
        apiKeyEnv: llm.apiKeyEnv || 'AGENT2API_API_KEY',
        apiKeyFile: llm.apiKeyFile,
        supportsImages: hit.supportsImages,
        maxTokens: Number(llm.maxTokens) || 3000,
        timeoutSeconds: Number(llm.timeoutSeconds) || 120
      });
      const live = this.#apply(hit);
      const at = this.now();
      const record = {
        at,
        from: before.model,
        to: hit.id,
        reason: clean(reason) || 'self',
        supportsImages: hit.supportsImages,
        live
      };
      this.update({ lastModelSwitch: record });
      if (this.status) this.status.lastModelSwitch = record;
      try {
        this.cfg?.memory?.store?.audit?.('global', 'model-switch', 'model_switched', record);
      } catch {}
      return {
        ok: true,
        ...record,
        changed: before.model !== hit.id,
        before,
        saved: saved || null,

        pendingRestart: !live
      };
    } finally {
      this.switching = false;
    }
  }


  async switchToVision({ reason = 'vision' } = {}) {
    const list = await this.candidates({ fresh: true });
    const canSee = list.filter(item => item.supportsImages && item.kind !== 'embedding');
    if (!canSee.length) throw Error('MODEL_NO_VISION_CANDIDATE');
    const pick = VISION_PREFERENCE
      .map(name => canSee.find(item => item.id.toLowerCase() === name))
      .find(Boolean) || canSee[0];
    return this.switchTo(pick.id, { reason });
  }


  #apply(hit) {
    const live = clean(this.cfg?.llm?.type) === 'agent2api';
    if (!live) return false;
    this.cfg.llm.model = hit.id;


    if ('model' in this.cfg) this.cfg.model = hit.id;

    this.cfg.llm.supportsImages = hit.supportsImages;
    if (this.status) this.status.modelSettingsPendingRestart = false;
    return true;
  }


  async describe({ fresh = false, limit = 8 } = {}) {
    const now = this.current();
    let models = [];
    let catalogError = '';
    try {
      models = await this.candidates({ fresh });
    } catch (err) {
      catalogError = clean(err?.message) || 'CATALOG_UNAVAILABLE';
    }


    const seen = models.filter(item => item.supportsImages);
    const ranked = [
      ...VISION_PREFERENCE.map(name => seen.find(item => item.id.toLowerCase() === name)).filter(Boolean),
      ...seen.filter(item => !VISION_PREFERENCE.includes(item.id.toLowerCase()))
    ];
    return {
      ...now,
      catalogError,
      canSwitchToVision: seen.length > 0,
      visionModels: ranked.slice(0, Math.max(1, limit)).map(item => item.id),
      total: models.length
    };
  }
}


export function shortModelList(models = [], limit = 8) {
  const list = (Array.isArray(models) ? models : []).map(clean).filter(Boolean);
  return list.slice(0, Math.max(1, limit));
}


export function readLlm(root) {
  try {
    const raw = fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw).llm || {};
  } catch {
    return {};
  }
}
