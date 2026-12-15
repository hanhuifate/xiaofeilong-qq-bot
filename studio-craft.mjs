


export const CRAFT_TOOL_PREFIX = 'craft_';


export const SLIM_PLACEHOLDER = len =>
  `（已写入文件，${len} 字符，为省预算不再重发；这一串不是代码，不要发回来）`;


export const SLIM_PLACEHOLDER_RE = /（已写入文件，\d+ 字符，为省预算不再重发/;


export function isSlimPlaceholder(value) {
  return typeof value === 'string' && SLIM_PLACEHOLDER_RE.test(value);
}


export function createCraftLoop({
  tools = [], system = '', maxSteps = 24, maxTokens = 8000,
  chat, authorize = () => ({ok: true}), onStep = null, now = () => Date.now(),
  keepImageBatches = 1, onSlim = null,


  wrapUpSteps = 0,

  wrapUpTools = null,


  sceneWriteLimit = 6,


  sceneWriteCeiling = 15,

  forceVerdict = true,
  verdictTool = 'craft_verdict'
} = {}) {
  if (typeof chat !== 'function') throw new Error('CRAFT_NO_CHAT：没有能发请求的 chat 函数');
  const byName = new Map(tools.map(t => [t.name, t]));


  const canJudge = byName.has(verdictTool);
  const wrapSteps = (() => {
    if (!canJudge || maxSteps < 6) return 0;
    const want = Number(wrapUpSteps) > 0 ? Number(wrapUpSteps) : Math.floor(maxSteps / 10);
    return Math.max(3, Math.min(8, want));
  })();
  const wrapFrom = maxSteps - wrapSteps;
  const wrapSet = (() => {
    const explicit = Array.isArray(wrapUpTools) ? wrapUpTools.filter(Boolean) : null;
    if (explicit) return new Set(explicit);

    return new Set([...byName.keys()].filter(n => /_(verdict|look|listen|frames)$/.test(n)));
  })();

  const wrapOffered = (() => {
    const picked = tools.filter(t => wrapSet.has(t.name));
    return picked.length ? picked : tools;
  })();


  const slimSpec = new Map();
  for (const t of tools) {
    const fields = Array.isArray(t.slimArgs) ? t.slimArgs.filter(Boolean) : [];
    if (t.name && fields.length) slimSpec.set(t.name, fields);
  }


  async function run({task, ctx = {}, images = null}) {
    const messages = [];
    if (system) messages.push({role: 'system', content: system});
    messages.push({role: 'user', content: String(task || '')});
    if (Array.isArray(images) && images.length) {

      messages[messages.length - 1] = {
        role: 'user',
        content: [{type: 'text', text: String(task || '')},
          ...images.map(p => ({type: 'image_path', path: p}))]
      };
    }


    const taskMessage = messages[messages.length - 1];

    const steps = [];
    const usage = {input: 0, output: 0, cached: 0, calls: 0};


    const slimming = {slimmedCalls: 0, slimmedChars: 0, droppedImages: 0};
    const perTurn = [];


    const cachedInput = [];
    let repeats = {};
    let lastSignature = '';


    let decided = null;


    const sceneWrites = new Map();

    let looks = 0;

    let doneTalking = false;
    let lastContent = '';
    const wrap = {steps: wrapSteps, from: wrapFrom, restricted: [], forced: false, noticed: 0,
      forcedFallback: false, forcedError: '', denied: 0, deniedCode: '', verdictDenied: '',
      keptSound: []};
    wrap.restricted = wrapSteps ? wrapOffered.map(t => t.name) : [];


    const soundTools = tools.filter(t => /^craft_(speak|sing|music)$/.test(String(t.name || '')));
    const recordedSound = () => steps.some(s => s?.ok && /^craft_(speak|sing|music)$/.test(String(s.tool || '')));
    const offeredFor = wrapUp => {
      if (!wrapUp) return tools;
      if (!soundTools.length || recordedSound()) return wrapOffered;
      const extra = soundTools.filter(t => !wrapOffered.includes(t));
      wrap.keptSound = extra.map(t => t.name);
      return extra.length ? [...wrapOffered, ...extra] : wrapOffered;
    };


    const result = payload => ({...payload,
      verdict: decided, judged: !!decided, wrapUp: {...wrap},
      usage: {...usage, perTurn, cachedPerTurn: cachedInput, slimming}});


    const recordVerdict = args => {
      decided = {
        verdict: normalizeVerdict(args?.verdict),
        why: String(args?.why || '').slice(0, 2000),
        fix: String(args?.fix || '').slice(0, 2000)
      };
    };

    for (let i = 0; i < maxSteps; i++) {
      const at = now();


      const wrapUp = wrapSteps > 0 && i >= wrapFrom && !decided;
      const offered = offeredFor(wrapUp);
      if (wrapUp) {
        const left = maxSteps - i;
        const sound = wrap.keptSound.length
          ? `这一轮还没有落定人声/配乐：${wrap.keptSound.join(' / ')} 还留在你手上，**先把念白录好**（主人要的是字幕跟着你自己的声音走），再 craft_look / craft_listen 复核、交判断。`
          : '';
        const text = wrap.noticed === 0
          ? `还剩 ${left} 步，**开始收工**：从现在起不再改画面（工具只留"看 / 听 / 交判断"）。`
            + (sound ? sound : '')
            + '先 craft_look 看一眼（有声音就 craft_listen 听一遍），'
            + `然后用 ${verdictTool} 交判断：pass / revise / stop，并说清依据。`
          : `还剩 ${left} 步，你还没交判断。现在就调 ${verdictTool} 收工 —— `
            + '没做完就如实说没做完，不确定就 revise，但必须把判断交出来。';
        const last = messages[messages.length - 1];
        if (!(last?.role === 'user' && last.content === text)) {
          messages.push({role: 'user', content: text});
          wrap.noticed++;
        }
      }


      const slim = slimHistory(messages, {slimSpec, keepImageBatches, protectedMessage: taskMessage});
      if (slim.slimmedCalls || slim.droppedImages) {
        slimming.slimmedCalls += slim.slimmedCalls;
        slimming.slimmedChars += slim.slimmedChars;
        slimming.droppedImages += slim.droppedImages;
        onSlim?.({step: i, ...slim});
      }
      const turn = await chat({messages, tools: offered, maxTokens, step: i});
      usage.calls++;
      if (turn?.usage) {
        usage.input += Number(turn.usage.input_tokens) || 0;
        usage.output += Number(turn.usage.output_tokens) || 0;
        usage.cached += Number(turn.usage.cached_input_tokens) || 0;
        perTurn.push(Number(turn.usage.input_tokens) || 0);
        cachedInput.push(Number(turn.usage.cached_input_tokens) || 0);
      }
      if (!turn?.ok) {

        return result({ok: false, reason: turn?.reason || 'CRAFT_TURN_FAILED',
          detail: turn?.error || '', steps, messages});
      }

      const calls = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
      lastContent = turn.content || '';


      if (!calls.length) {
        doneTalking = true;
        break;
      }


      messages.push(turn.assistantMessage || {role: 'assistant', content: turn.content || '', tool_calls: calls});

      for (const call of calls) {
        const name = call?.function?.name || call?.name || '';
        const tool = byName.get(name);
        const startedAt = now();
        let args = {};
        try {
          args = parseArgs(call?.function?.arguments ?? call?.arguments);
        } catch (error) {
          const rec = {step: i, tool: name, args: null, ok: false, ms: now() - startedAt,
            error: `参数不是合法 JSON：${String(error?.message || error).slice(0, 120)}`};
          steps.push(rec); onStep?.(rec);
          messages.push(toolResult(call, `参数解析失败：${rec.error}`));
          continue;
        }


        if (!tool) {
          const rec = {step: i, tool: name, args, ok: false, ms: 0,
            error: 'CRAFT_UNKNOWN_TOOL',
            available: [...byName.keys()]};
          steps.push(rec); onStep?.(rec);
          messages.push(toolResult(call,
            `没有名为 ${name} 的工具。可用：${[...byName.keys()].join('、')}`));
          continue;
        }


        const permitted = tool.requires
          ? authorize({name: tool.requires, tool: tool.name, args})
          : {ok: true};
        if (!permitted?.ok) {
          const rec = {step: i, tool: name, args, ok: false, ms: 0,
            error: permitted?.code || 'CRAFT_NOT_AUTHORIZED'};


          wrap.denied++;
          wrap.deniedCode = rec.error;
          if (name === verdictTool) {
            wrap.verdictDenied = rec.error;


            doneTalking = true;
          }
          steps.push(rec); onStep?.(rec);
          messages.push(toolResult(call,
            `这个动作没有被授权：${rec.error}。请换一个不需要该权限的做法，或如实说明你做不到。`));
          continue;
        }


        const sceneIndex = name === 'craft_write_scene' && args && args.index !== undefined
          && args.index !== null && args.index !== '' ? Number(args.index) : null;
        const sceneRec = sceneIndex !== null && Number.isFinite(sceneIndex)
          ? (sceneWrites.get(sceneIndex) || {count: 0, total: 0, lastLook: looks}) : null;


        if (sceneRec && looks > sceneRec.lastLook) {
          sceneRec.count = 0;
          sceneRec.lastLook = looks;
        }
        if (sceneRec) sceneWrites.set(sceneIndex, sceneRec);
        if (sceneRec && sceneWriteLimit > 0 && sceneRec.count >= sceneWriteLimit) {
          const used = sceneRec.count;
          const rec = {step: i, tool: name, args, ok: false, ms: 0, guard: true,
            code: 'CRAFT_SCENE_BUDGET',
            note: `第 ${sceneIndex} 镜已经改了 ${used} 次（上限 ${sceneWriteLimit}）`};
          steps.push(rec); onStep?.(rec);
          messages.push(toolResult(call,
            `第 ${sceneIndex} 镜你已经重写了 ${used} 次，这一轮的配额用完了。`
            + '别再改它 —— 用 craft_look 看一眼现在的画面，再决定是去推进别的镜、'
            + `还是用 ${verdictTool} 交判断。改措辞不算改画面。`));
          continue;
        }
        if (sceneRec && sceneWriteCeiling > 0 && sceneRec.total >= sceneWriteCeiling) {
          const rec = {step: i, tool: name, args, ok: false, ms: 0, guard: true,
            code: 'CRAFT_SCENE_BUDGET',
            note: `第 ${sceneIndex} 镜这一轮已经改了 ${sceneRec.total} 次（总上限 ${sceneWriteCeiling}）`};
          steps.push(rec); onStep?.(rec);
          messages.push(toolResult(call,
            `第 ${sceneIndex} 镜这一轮已经改过 ${sceneRec.total} 次了，到此为止 ——`
            + ` 把力气花在别的镜上，或者用 ${verdictTool} 如实交判断（差的就是差）。`));
          continue;
        }

        let record;


        let outcome = null;
        try {
          outcome = await tool.handler(args, ctx);
          record = {step: i, tool: name, args, ok: outcome?.ok !== false,
            ms: now() - startedAt, summary: summarizeOut(outcome),

            code: outcome?.code || '', note: outcome?.note || ''};
          if (outcome?.forModel !== undefined) record.forModel = String(outcome.forModel).slice(0, 400);
        } catch (error) {
          record = {step: i, tool: name, args, ok: false, ms: now() - startedAt,
            error: String(error?.message || error).slice(0, 200)};
        }
        steps.push(record); onStep?.(record);


        if (record.ok && name === verdictTool) recordVerdict(args);


        if (record.ok && name === 'craft_look') looks += 1;

        if (record.ok && name === 'craft_write_scene' && sceneIndex !== null
            && Number.isFinite(sceneIndex)) {
          const rec = sceneWrites.get(sceneIndex) || {count: 0, total: 0, lastLook: looks};
          rec.count += 1;
          rec.total += 1;
          rec.lastLook = looks;
          sceneWrites.set(sceneIndex, rec);
        }


        const sig = `${name}:${JSON.stringify(args)}`;
        if (!record.ok && !record.guard) {
          repeats[sig] = (repeats[sig] || 0) + 1;
          if (repeats[sig] >= 2) {
            return result({ok: false, reason: 'CRAFT_REPEATED_FAILURE',
              detail: `${name} 用同一份参数连续失败 ${repeats[sig]} 次：${record.error || record.code || ''}`,
              steps, messages});
          }
        } else {
          repeats = {};
        }
        lastSignature = sig;


        if (record.ok && Array.isArray(outcome?.images) && outcome.images.length) {
          messages.push(toolResult(call, toolFeedback(record, tool)));
          messages.push({role: 'user', content: [
            {type: 'text', text: `这是刚才 ${name} 得到的 ${outcome.images.length} 张图，请逐张看。`},
            ...outcome.images.slice(0, 8).map(p => ({type: 'image_path', path: p}))
          ]});
          continue;
        }
        messages.push(toolResult(call, toolFeedback(record, tool)));
      }


      if (decided) break;

      if (doneTalking) break;
    }


    if (!decided && canJudge && forceVerdict && !wrap.verdictDenied) {
      const vt = byName.get(verdictTool);
      wrap.forced = true;
      messages.push({role: 'user', content: `步数用完了，这一轮到此为止。现在只做一件事：`
        + `调 ${verdictTool} 把你的判断交出来（pass / revise / stop），并说清依据。`
        + '没做完就如实说没做完，不确定就 revise —— 但必须给判断。'});
      let turn = null;


      const forced = {type: 'function', function: {name: vt.name}};
      const askJudge = async choice => {
        usage.calls++;
        try {
          return await chat({messages, tools: [vt], maxTokens, step: maxSteps, final: true,
            toolChoice: choice});
        } catch (error) {
          return {ok: false, error: String(error?.message || error).slice(0, 200)};
        }
      };
      turn = await askJudge(forced);


      if (!turn?.ok) {
        wrap.forcedFallback = true;
        wrap.forcedError = String(turn?.error || turn?.code || '').slice(0, 200);
        turn = await askJudge('auto');
      }
      if (turn?.usage) {
        usage.input += Number(turn.usage.input_tokens) || 0;
        usage.output += Number(turn.usage.output_tokens) || 0;
        usage.cached += Number(turn.usage.cached_input_tokens) || 0;
        perTurn.push(Number(turn.usage.input_tokens) || 0);
        cachedInput.push(Number(turn.usage.cached_input_tokens) || 0);
      }
      for (const call of (Array.isArray(turn?.toolCalls) ? turn.toolCalls : [])) {
        const name = call?.function?.name || call?.name || '';
        if (name !== verdictTool) continue;
        let args = {};
        try { args = parseArgs(call?.function?.arguments ?? call?.arguments); }
        catch { continue; }
        const startedAt = now();
        const permitted = vt.requires
          ? authorize({name: vt.requires, tool: vt.name, args}) : {ok: true};
        let record;
        if (!permitted?.ok) {
          wrap.denied++;
          wrap.deniedCode = permitted?.code || 'CRAFT_NOT_AUTHORIZED';
          wrap.verdictDenied = wrap.deniedCode;
          record = {step: maxSteps, tool: name, args, ok: false, ms: 0,
            error: permitted?.code || 'CRAFT_NOT_AUTHORIZED'};
        } else {
          try {
            const outcome = await vt.handler(args, ctx);
            record = {step: maxSteps, tool: name, args, ok: outcome?.ok !== false,
              ms: now() - startedAt, code: outcome?.code || '', note: outcome?.note || ''};
          } catch (error) {
            record = {step: maxSteps, tool: name, args, ok: false, ms: now() - startedAt,
              error: String(error?.message || error).slice(0, 200)};
          }
        }
        steps.push(record); onStep?.(record);
        messages.push(toolResult(call, toolFeedback(record, vt)));
        if (record.ok) recordVerdict(args);
        break;
      }
    }

    if (decided) {
      return result({ok: true, reason: 'CRAFT_JUDGED',
        detail: `她交了判断：${decided.verdict}`, steps, messages});
    }


    if (wrap.verdictDenied) {
      return result({ok: false, reason: 'CRAFT_VERDICT_DENIED',
        detail: `她想交判断，被授权拦下了：${wrap.verdictDenied}`, steps, messages});
    }

    if (doneTalking) {
      return result({ok: true, reason: 'CRAFT_DONE', steps, messages, result: lastContent});
    }

    return result({ok: false, reason: 'CRAFT_STEP_LIMIT',
      detail: `到达步数上限 ${maxSteps} 步还没收到完成信号，她也没交判断`,
      steps, messages});
  }

  return {run, toolNames: () => [...byName.keys()], tools, slimHistory,

    slimFields: () => Object.fromEntries(slimSpec)};
}


function normalizeVerdict(value) {
  return ['pass', 'revise', 'stop'].includes(value) ? value : 'revise';
}


function parseArgs(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  const text = String(raw).trim();
  if (!text) return {};
  return JSON.parse(text);
}


function toolResult(call, content) {
  return {role: 'tool', tool_call_id: call?.id || call?.function?.id || 'call_0',
    name: call?.function?.name || call?.name || '', content: String(content)};
}


function toolFeedback(record, tool) {
  if (record.ok) {
    return `${record.tool} 成功${record.summary ? '：' + record.summary : ''}`
      + (record.forModel ? `\n${record.forModel}` : '');
  }
  const head = `${record.tool} 失败：${record.error || record.code || '未知原因'}`;


  const detail = String(record.note || '').trim();
  const lines = [head];
  if (detail && !head.includes(detail)) lines.push(detail);
  if (record.forModel) lines.push(record.forModel);
  else if (tool?.hint) lines.push(`提示：${tool.hint}`);
  return lines.join('\n');
}


function summarizeOut(out) {
  if (out == null) return '';
  if (typeof out === 'string') return out.slice(0, 160);
  const bits = [];
  for (const key of ['note', 'path', 'output', 'count', 'code', 'reason']) {
    const v = out?.[key];
    if (v !== undefined && v !== null && v !== '') bits.push(`${key}=${String(v).slice(0, 80)}`);
  }
  return bits.join(' ').slice(0, 200);
}


function slimHistory(messages, {slimSpec = new Map(), keepImageBatches = 1,
  protectedMessage = null} = {}) {
  const stats = {slimmedCalls: 0, slimmedChars: 0, droppedImages: 0};


  const failedCalls = new Set();
  for (const m of messages) {
    if (m?.role !== 'tool' || typeof m.content !== 'string') continue;
    if (/失败：/.test(m.content)) failedCalls.add(m.tool_call_id || '');
  }


  for (const m of messages) {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const c of m.tool_calls) {
      const name = c?.function?.name || c?.name;
      const fields = slimSpec.get(name);
      if (!fields) continue;
      const holder = c?.function || c;
      const raw = holder?.arguments;
      if (typeof raw !== 'string' || !raw) continue;
      const callId = c?.id || c?.function?.id || '';
      if (failedCalls.has(callId)) continue;
      let obj;
      try { obj = JSON.parse(raw); } catch { continue; }
      if (obj.__slimmed) continue;
      let changed = false;
      for (const f of fields) {
        if (typeof obj[f] === 'string' && obj[f].length) {
          stats.slimmedChars += obj[f].length;
          obj[f] = SLIM_PLACEHOLDER(obj[f].length);
          changed = true;
        }
      }
      if (!changed) continue;
      obj.__slimmed = true;
      holder.arguments = JSON.stringify(obj);
      stats.slimmedCalls++;
    }
  }


  const batches = [];
  for (const m of messages) {
    if (m?.role !== 'user' || !Array.isArray(m.content)) continue;
    if (m.content.some(p => p?.type === 'image_path')) batches.push(m);
  }

  const protectedFirst = protectedMessage
    || (batches.length ? batches[0] : null);
  const droppable = batches.filter(m => m !== protectedFirst);
  const keep = Math.max(0, Number(keepImageBatches) || 0);
  const toDrop = droppable.slice(0, Math.max(0, droppable.length - keep));
  for (const m of toDrop) {
    const n = m.content.filter(p => p?.type === 'image_path').length;
    stats.droppedImages += n;
    const text = m.content.filter(p => p?.type === 'text')
      .map(p => String(p.text || '')).join('\n');
    m.content = [{type: 'text',
      text: `${text}\n（这 ${n} 张画面已经在之前几轮里看过并据此做过了判断，`
        + `为省预算不再重复发送。需要重看就再调一次 craft_look。）`}];
  }
  return stats;
}