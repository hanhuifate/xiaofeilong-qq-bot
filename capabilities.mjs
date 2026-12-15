


export const CAPABILITY = {
  'qq_memory': 'memory.read',
  'bili_knowledge': 'bili.read',
  'bili_history': 'bili.read',
  'bili_inbox': 'bili.inbox',
  'bili_frames': 'bili.frames',
  'bili_audio': 'bili.audio',
  'bili_share': 'bili.share',
  'bili_profile': 'bili.read',
  'bili_request': 'bili.request',
  'qzone_comments': 'qzone.comment',
  'qq_bili': 'bili.control',
  'qq_context': 'context.read',
  'qq_image': 'image.read',
  'qq_ocr': 'image.read',


  'qq_model': 'settings.model',
  'qq_avatar': 'image.read',
  'qq_browser': 'web.read',
  'qq_draw': 'image.generate',
  'qq_manage': 'admin.moderation',


  'qq_recall': 'reply.prepare',


  'qq_outreach': 'owner.message',


  'qq_agent': 'agent.start',
  'video_studio': 'video.produce',


  'craft_write_scene': 'video.produce',
  'craft_render': 'video.produce',
  'craft_look': 'video.produce',
  'craft_listen': 'video.produce',
  'craft_music': 'video.produce',


  'craft_sing': 'video.produce',
  'craft_speak': 'video.produce',


  'craft_frames': 'video.produce',
  'craft_use_image': 'video.produce',
  'craft_image': 'image.generate',


  'craft_vram': 'video.produce',
  'craft_verdict': 'video.produce',


  'craft_read_scene': 'video.produce',
  'craft_patch_scene': 'video.produce',


  'craft_sfx': 'video.produce',
  'qq_prepare_reply': 'reply.prepare',
  'qq_preference': 'settings.social',


  'qq_reaction': 'reaction.send',
  'qq_favorites': 'image.read',
  'qq_qzone': 'qzone.post',
  'qq_account': 'account.edit',
  'qq_voice': 'voice.send',
  'qq_crosschat': 'crosschat.send',
  'bili_interact': 'bili.like',
  'qq_sticker': 'sticker.read',
  'video_memory': 'video.read',
  'qq_self': 'self.read',
  'qq_plan': 'self.plan'
};


export const CHAT_CAPABILITIES = new Set([
  'memory.read', 'bili.read', 'bili.frames', 'bili.audio', 'context.read', 'image.read', 'sticker.read',
  'self.read', 'self.update', 'video.read', 'video.note', 'bili.inbox',


  'video.propose', 'video.cancel',
  'web.read', 'web.act', 'reaction.send', 'poke.send', 'sticker.send', 'sticker.collect', 'voice.send',
  'image.generate', 'reply.prepare',


  'self.plan',


  'bili.request',


  'qzone.comment',


  'owner.message'
]);


export const CHAT_PUBLISH_CAPABILITIES = new Set([
  'bili.like', 'bili.unlike', 'bili.favorite', 'bili.unfavorite', 'bili.coin', 'bili.comment',

  'bili.dm'
]);


export const AUTONOMY_DEFAULT_CAPABILITIES = [
  'self.read', 'self.update',
  'self.plan',
  'memory.read', 'bili.read', 'bili.browse', 'bili.frames', 'bili.audio',
  'bili.control',
  'bili.like', 'bili.unlike', 'bili.favorite', 'bili.unfavorite', 'bili.coin', 'bili.comment', 'bili.dm',
  'bili.inbox', 'bili.share',
  'context.read', 'image.read', 'web.read',
  'video.read', 'video.note', 'qzone.post',
  'sticker.read', 'sticker.collect', 'sticker.send',


  'owner.message'
];


export const OWNER_ONLY_PREFIXES = ['admin.', 'account.', 'crosschat.', 'qzone.', 'bili.control', 'settings.', 'agent.'];


export const DENY_CODE = {
  'crosschat.send': 'OWNER_PRIVATE_REQUIRED',
  'settings.social': 'PREFERENCE_NOT_ALLOWED',
  'settings.model': 'MODEL_SWITCH_NOT_ALLOWED',
  'qzone.post': 'OWNER_PRIVATE',
  'account.edit': 'OWNER_PRIVATE',
  'bili.share': 'BILI_SHARE_NOT_ALLOWED',
  'bili.control': 'BILI_WATCH_NOT_ALLOWED',
  'bili.dm': 'BILI_DM_NOT_ALLOWED',
  'bili.audio': 'BILI_AUDIO_NOT_ALLOWED',
  'sticker.tag': 'STICKER_NOT_ALLOWED',
  'voice.send': 'VOICE_NOT_ALLOWED',
  'image.generate': 'DRAW_NOT_ALLOWED',
  'web.act': 'BROWSER_NOT_ALLOWED',
  'admin.moderation': 'ADMIN_NOT_ALLOWED',
  'video.propose': 'VIDEO_PROPOSE_NOT_ALLOWED',
  'video.produce': 'VIDEO_PRODUCE_NOT_ALLOWED',
  'video.publish': 'VIDEO_PUBLISH_NOT_ALLOWED',
  'video.cancel': 'VIDEO_CANCEL_NOT_ALLOWED',
  'self.rollback': 'SELF_ROLLBACK_NOT_ALLOWED',
  'agent.start': 'AGENT_OWNER_ONLY',
  'agent.cancel': 'AGENT_OWNER_ONLY',
  'agent.read': 'AGENT_OWNER_ONLY'
};

const deny = (capability, code, source) => ({
  ok: false, capability, source, code: code || DENY_CODE[capability] || 'CAPABILITY_NOT_GRANTED'
});

export function capabilityOf(tool, args = {}) {
  if (tool === 'qq_agent') {


    const op = String(args.operation || 'status').trim();
    if (op === 'start' || op === 'say') return 'agent.start';
    if (op === 'cancel') return 'agent.cancel';
    return 'agent.read';
  }
  if (tool === 'bili_interact') {
    const op = String(args.operation || '').trim();
    if (op === 'coin') return 'bili.coin';
    if (op === 'favorite') return 'bili.favorite';
    if (op === 'unfavorite') return 'bili.unfavorite';
    if (op === 'unlike') return 'bili.unlike';
    if (op === 'comment') return 'bili.comment';
    return 'bili.like';
  }
  if (tool === 'bili_audio') {

    return 'bili.audio';
  }
  if (tool === 'bili_share') {

    return 'bili.share';
  }
  if (tool === 'bili_inbox') {
    const op = String(args.operation || 'status');
    if (op === 'reply') return 'bili.comment';
    if (op === 'dm_send') return 'bili.dm';
    return 'bili.inbox';
  }
  if (tool === 'qq_sticker') {
    const op = String(args.operation || 'search');
    if (op === 'send') return 'sticker.send';
    if (op === 'tag') return 'sticker.tag';
    if (op === 'collect') return 'sticker.collect';
    return 'sticker.read';
  }
  if (tool === 'qq_plan') {


    return 'self.plan';
  }
  if (tool === 'video_memory') {
    const op = String(args.operation || 'list');
    return op === 'list' || op === 'read' || op === 'history' ? 'video.read' : 'video.note';
  }
  if (tool === 'qq_browser') {

    return String(args.type || 'none') === 'none' ? 'web.read' : 'web.act';
  }
  if (tool === 'qq_self') {

    const op = String(args.operation || 'read');
    if (op === 'rollback') return 'self.rollback';
    return op === 'update' ? 'self.update' : 'self.read';
  }
  if (tool === 'qq_bili') {


    const op = String(args.operation || 'status');
    return op === 'start' || op === 'browse' ? 'bili.control' : 'bili.read';
  }
  if (tool === 'qq_voice') return 'voice.send';
  if (tool === 'bili_request') {


    const op = String(args.operation || 'request');
    if (op === 'approve' || op === 'reject') return 'bili.request.decide';
    return 'bili.request';
  }
  if (tool === 'qzone_comments') {


    const op = String(args.operation || 'status');
    return op === 'sync' || op === 'reconcile' ? 'qzone.comment' : 'qzone.comment';
  }
  if (tool === 'bili_profile') return 'bili.read';
  if (tool === 'video_studio') {


    const op = String(args.operation || 'status');
    if (op === 'propose') return 'video.propose';
    if (op === 'cancel') return 'video.cancel';


    if (op === 'reopen') return 'video.cancel';
    if (op === 'publish') return 'video.publish';
    if (['status', 'list', 'explain', 'review'].includes(op)) return 'video.read';
    return 'video.produce';
  }
  if (['qq_reaction'].includes(tool)) return 'reaction.send';
  if (['qq_favorites', 'qq_qzone', 'qq_account', 'qq_crosschat'].includes(tool)) {
    return tool === 'qq_favorites' ? 'image.read'
      : tool === 'qq_qzone' ? 'qzone.post'
        : tool === 'qq_account' ? 'account.edit' : 'crosschat.send';
  }
  return CAPABILITY[tool] || 'unknown';
}


export function authorize({ tool, args = {}, context = {}, event = null, owner = '', autonomy = null } = {}) {
  const capability = capabilityOf(tool, args);
  const isOwner = !!owner && String(event?.user_id || '') === String(owner);


  if (capability.startsWith('admin.')) {
    if (isOwner) return { ok: true, source: 'owner', capability };


    if (!owner) return { ok: true, source: 'moderation', capability, deferred: true };
    return deny(capability, 'ADMIN_NOT_ALLOWED', 'chat');
  }

  if (isOwner) return { ok: true, source: 'owner', capability };


  const task = autonomy || context?._autonomy;
  if (task && task.verified === true) {
    if (task.expiresAt && Number(task.expiresAt) < Date.now()) {
      return deny(capability, 'AUTONOMY_EXPIRED', 'autonomous');
    }
    if (Array.isArray(task.capabilities) && task.capabilities.includes(capability)) {
      return { ok: true, source: 'autonomous', capability, task };
    }
    return deny(capability, 'AUTONOMY_NOT_GRANTED', 'autonomous');
  }


  if (CHAT_CAPABILITIES.has(capability)) return { ok: true, source: 'chat', capability };
  if (CHAT_PUBLISH_CAPABILITIES.has(capability)) return { ok: true, source: 'chat', capability };

  return deny(capability, '', 'chat');
}


export function requiresOwner(capability) {
  return OWNER_ONLY_PREFIXES.some(prefix => capability.startsWith(prefix));
}
