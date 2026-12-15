


export const DRAW_TERMS = /(?:画一张|画个|画一个|画幅|画张|再画|给我画|帮我画|画一下|画出来|生成一张|生成个|生成一个|来一张|来张|出个图|出张图|作图|画图|画只|画条|画你|画我|画自己|画她自己|画他自己|画自己)/;


const REFUSAL = /(?:没法|不能|无法|没办法|做不到|不会|没有|缺少|缺)(?:直接|继续|现在|再)?(?:生图|画图|作图|生成图片|画出来|作图能力|生图能力)/;

export function asksForPicture(text) {
  const value = String(text || '');
  if (!value.trim()) return false;
  if (/(?:不要|不用|别|先别|停止)(?:再)?(?:画|生成|作图)/.test(value)) return false;
  return DRAW_TERMS.test(value);
}


export function asksForSelfPortrait(text) {
  const value = String(text || '');
  if (/(?:上次|之前|刚才|原来|旧的|那张)(?:画的|那张|的图|作的)/.test(value)) return false;
  return /(?:你自己|画你|你形象|小龙的样子|你自己现在的样子|你这只龙|你本人|她自己)/.test(value);
}


export function drawGuard({prompt = '', known = [], text = '', allowResend = false} = {}) {
  const wantsSelf = asksForSelfPortrait(text);
  const same = known.find(item => prompt && String(item.prompt || '') === String(prompt).trim());
  if (same) return advise('SAME_PROMPT_DRAWN',
    `这一句之前已经画过，同一张图还在（${same.label || same.prompt || same.id}）；想再发一次可以直接发原图。这次仍按她自己的判断提交。`, same, known);

  if (wantsSelf && known.length && !allowResend) {
    const latest = known[0];
    return advise('SELF_PORTRAIT_EXISTS',
      `当前对话里已经有她自己画的一张（${latest.label || latest.prompt || latest.id}）；要发原图就用 qq_prepare_reply(imageId)。这次仍按她自己的判断提交，不拦。`, latest, known);
  }
  return {submit: true};
}


function advise(code, note, item, known) {
  return {submit: true, code, note,
    known: known.slice(0, 3).map(x => ({imageId: x.id, label: x.label || '', prompt: x.prompt || ''})),
    imageId: item?.id || ''};
}


export function drawCapabilityNote({enabled = false, known = [], wantsSelf = false} = {}) {
  if (!enabled) return '';
  const picture = known.length
    ? `当前对话里已经有她自己画的图（${known[0].label || known[0].prompt || known[0].id}），可以先用 qq_context(kind=images, query) 或 qq_sticker(operation=search) 找到并直接发原图。`
    : '当前对话里还没有她画过的图。';
  return (wantsSelf ? '这一轮群友确实在要她画一张自己，宿主也确认生图可用：真要画就在 doubaoImage 里填 prompt 并说明还没画完，不要凭想象描述一张并不存在的图。' : '')
    + `不要说自己"没法直接生图""没有生图能力""生不了图"——那是不成立的陈述；生图经 doubaoImage 异步排队，完成后宿主单独发图。`
    + `生图可用与否只取决于宿主资源开关，与你这一轮有没有被点名无关：想画就填 prompt，宿主会提交，不会因为"这轮不是直答"被挡回来。${picture}`
    + `只有服务确实没开、或宿主明确报错时，才按那个真实原因解释（例如浏览器休眠未唤醒）。`;
}


export function deniesDrawing(text) {
  return REFUSAL.test(String(text || ''));
}
