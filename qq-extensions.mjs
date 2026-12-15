import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {QwenVoiceSynthesizer} from './speech-output.mjs';
import {BreezeVoiceSynthesizer} from './breeze-voice.mjs';
import {FeiyuSingingService,selectSingingSong,extractSongRequest} from './singing-service.mjs';

const SINGING_CACHE_VERSION = 4;
import {MusicfoxSourceResolver} from './music-source.mjs';

const object=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const string={type:'string'},operation=values=>({type:'string',enum:values});

const imageSpec=object({source:operation(['generated','sticker','frame','public','draw']),id:string,bvid:string,
  at:{type:'number'},query:string,prompt:string,limit:{type:'number'}},['source']);
const refSpec=object({kind:operation(['video_note','video_session','bili_card']),id:string},['kind','id']);
const qzoneGroup=object({content:string,images:{type:'array',items:imageSpec},refs:{type:'array',items:refSpec}});
export const extensionTools=()=>[
 {name:'qq_reaction',description:'给当前对话中一条已知消息贴表情回应或取消。messageId用messages里的真实消息ID。可以只贴表情而不发文字，按语境偶尔用，不刷屏。',inputSchema:object({messageId:string,emoji:operation(['👍','😂','❤️','👀','🤔','😅','😮','😡']),cancel:{type:'boolean'}},['messageId','emoji'])},
 {name:'qq_favorites',description:'按需列出、查看或选用机器人QQ账号收藏的表情。先list拿ID，再show看真实图像，send仅准备向当前对话发图；不能凭序号猜图。',inputSchema:object({operation:operation(['list','show','send']),id:string,offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:30}},['operation'])},
 {name:'qq_qzone',description:'发 QQ 空间说说。operation=publish 直接发布（主人已授权，不需要再请示或等确认）；preview 只生成预览不发布；assets 看她现在能用的配图素材；status 看最近发过什么；cancel 取消还在等素材的草稿。images 每项写明来源：generated/sticker=她自己画过的图（id 来自 assets）、frame=视频抽帧（bvid + at 秒）、public=公开图库（query 关键词）、draw=现画一张（prompt，异步生成，齐了再发）。平台一条最多 9 张图、单图 5MB；超了会返回 QZONE_IMAGE_LIMIT，需要她自己挑图、拼图或用 groups 分成几条，不会自动截断或丢图。refs 可关联用到的视频笔记/观看记录/知识卡，方便以后回查。某张素材取不到时不会替你整条作废：返回 needs_choice，你再用同一个 postId 给一组新的 images，或明确 dropFailed=true 用现有的图和文字发，或干脆不发。',inputSchema:object({operation:operation(['publish','preview','assets','status','cancel']),content:string,visibility:operation(['friends','public','self']),images:{type:'array',items:imageSpec},refs:{type:'array',items:refSpec},groups:{type:'array',items:qzoneGroup,maxItems:6},postId:string,dropFailed:{type:'boolean'}},['operation'])},
 {name:'qq_account',description:'查询机器人自己的公开资料；修改必须由主人私聊prepare，再在下一条消息确认。一次修改一项：nickname昵称、signature签名、sex性别、avatar图库图片ID、status在线状态。',inputSchema:object({operation:operation(['read','prepare','pending','confirm','cancel']),field:operation(['nickname','signature','sex','avatar','status']),value:string,approvalId:string},['operation'])},
 {name:'qq_voice',description:'按需发送语音。按意图选模式：普通说短句用speech；用户明确要普通语音引擎带一点旋律也用speech，并在instruction写清旋律、节奏和情绪；已有原唱或用户说“翻唱”用cover，只转换音色并保留原调、原速度、气口和连音；明确要清唱原创短句用singing，song留空且text与lyrics传同一段短句。long发长语音。点名歌曲但没有清唱旋律时先搜索原有演唱并走cover，不能把歌名当歌词或用随机旋律冒充原曲。用户指定后半段时section=second_half，必须按该区间生成。可用artist限定歌手；默认生成开头60秒。拿不到完整音源时返回needs_login/unavailable/not_found，须如实说明。翻唱始终保留原曲调性，不会整体移调伴奏或和声。operation=search先只查候选（catalog 是本地目录里确认能用的歌，candidates 是音源接口返回的歌），把候选念给对方或自己挑一个，再在 send 里传确切 id：songId=本地目录 id，sourceId=netease-<数字>。id 必须原样使用，不能自己编。voices查询后端状态和语音长度上限。群聊和私聊使用同一专用音色。普通语音可填写instruction，用简短自然语言描述这句话的语气、情绪和语速，结合聊天上下文，不要把说明写进朗读正文。',inputSchema:object({operation:operation(['voices','search','send']),mode:operation(['speech','long','singing','cover']),section:operation(['selected','second_half']),artist:string,characterId:string,text:string,instruction:string,song:string,lyrics:string,songId:string,sourceId:string},['operation'])}
].map(tool=>({type:'function',...tool}));

export class QQExtensions {


 constructor(bot){this.bot=bot;this.favorites=new Map();this.favoriteAt=0;this.voices=new Map();this.rates=new Map();this.paceChains=new Map();this.voiceSynthesizer=bot.voiceSynthesizer||null;this.singingService=bot.singingService||null;this.localSpeech=bot.localSpeech||bot.synthesizeLocalSpeech||null;}
 guard(context,call){
  const b=this.bot,h=context._host,event=h?.event,chat=String(call.chat);
  if(!h||!event||h.chat!==chat||!b.ready||h.epoch!==b.connectionEpoch||h.contextEpoch!==(b.group(chat).contextEpoch||0)||b.paused(chat))throw Error('QQ_CONTEXT_EXPIRED');
  return {event,chat};
 }
 owner(context,call){
  const target=this.guard(context,call),{event}=target;
  const owners=this.bot.moderation.settings().owners.map(String);
  if(context.mode!=='direct'||event._mixedBatch||event.message_type!=='private'||!owners.includes(String(event.user_id)))throw Error('OWNER_PRIVATE_REQUIRED');
  return target;
 }
 init(){
  const db=this.bot.memory.store?.db;if(!db)throw Error('DURABLE_STORAGE_REQUIRED');
  db.exec(`CREATE TABLE IF NOT EXISTS qq_extension_approvals(id TEXT PRIMARY KEY,chat TEXT NOT NULL,actor TEXT NOT NULL,
    kind TEXT NOT NULL,source_id TEXT NOT NULL,expires INTEGER NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL,result TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS qq_extension_receipts(id TEXT PRIMARY KEY,at INTEGER NOT NULL,state TEXT NOT NULL,result TEXT NOT NULL);`);
  return db;
 }
 async once(key,work){
  const db=this.init(),id=createHash('sha256').update(key).digest('hex');
  const previous=db.prepare('SELECT * FROM qq_extension_receipts WHERE id=?').get(id);
  if(previous){if(previous.state==='completed')return JSON.parse(previous.result);throw Error('PREVIOUS_RESULT_UNCERTAIN');}
  db.prepare('INSERT INTO qq_extension_receipts VALUES(?,?,?,?)').run(id,Date.now(),'sending','{}');
  try {const result=await work();db.prepare("UPDATE qq_extension_receipts SET state='completed',result=? WHERE id=?").run(JSON.stringify(result),id);return result;}
  catch(error){db.prepare("UPDATE qq_extension_receipts SET state='uncertain' WHERE id=?").run(id);throw error;}
 }


 pace(key,seconds,{maxWaitMs=20000}={}){
  const gap=Math.max(0,(Number(seconds)||0)*1000);
  const ceiling=Math.max(0,Number(maxWaitMs)||0);
  const chain=this.paceChains.get(key)||Promise.resolve();
  const next=chain.then(async()=>{
   const waitMs=Math.min(ceiling,gap-(Date.now()-(this.rates.get(key)||0)));
   if(waitMs>0)await new Promise(resolve=>setTimeout(resolve,waitMs));
   this.rates.set(key,Date.now());
  });
  this.paceChains.set(key,next.catch(()=>{}));
  return next;
 }
 image(chat,id){
  const outgoing=this.bot.media?.outgoing?.(chat,id);if(outgoing?.data?.file)return outgoing.data.file;
  const item=this.bot.media?.get(chat,id);if(!item)throw Error('IMAGE_NOT_AVAILABLE');
  return pathToFileURL(this.bot.media.files(chat,item).original).href;
 }


 async qzone(args,context,call,{event,autonomous}={}){
  const publisher=this.bot.qzonePublisher;
  if(!publisher)throw Error('QZONE_UNAVAILABLE');
  const op=String(args.operation||'publish');
  const owner=String(this.bot.moderation?.settings?.().owners?.[0]||'');

  if(!autonomous){
   const ownerPrivate=!!event&&event.message_type==='private'&&!event._mixedBatch&&
     String(event.user_id)===owner&&context.mode==='direct';
   if(!ownerPrivate)throw Error('QZONE_NOT_ALLOWED_HERE');
  }
  const source=autonomous?'autonomy':(event&&String(event.user_id)===owner?'owner':'chat');
  if(op==='status'){
   const posts=publisher.posts({limit:6});
   return {data:{stats:publisher.stats(),posts:posts.map(post=>({id:post.id,status:post.status,
     content:String(post.content).slice(0,120),tid:post.tid||'',images:post.assets.length,
     createdAt:post.created_at,publishedAt:post.published_at,error:post.error||'',
     sources:post.assets.map(a=>a.sourceLabel||a.kind)})),
     notice:'只列本机真实记录。status=uncertain 表示平台回执没确认到，先去空间看清楚，不要直接重发。'}};
  }
  if(op==='assets'){
   const generated=(this.bot.stickers?.rows?.()||[]).filter(row=>row.kind==='generated').slice(0,12)
     .map(row=>({source:'generated',id:row.id,label:row.label||row.prompt||'',used:Number(row.uses)||0}));
   const frames=(this.bot.videoMemory?.recentAssets?.(12)||[]).map(asset=>({source:'frame',bvid:asset.bvid,
     at:asset.at,label:asset.title?`视频《${asset.title}》${Math.floor(asset.at/60)}:${String(asset.at%60).padStart(2,'0')}`:asset.bvid}));
   return {data:{generated,frames,
     public:{source:'public',how:'给 query 关键词，从维基共享资源挑一张许可清楚的图',license:'随图返回许可与作者'},
     blocked:'聊天图片和群里收来的表情包不能公开，不要拿来配说说。',
     notice:'配图可以只用一种，也可以组合。平台一条最多 9 张图；不够放就自己挑、拼图或分几条发。'}};
  }
  if(op==='cancel'){
   const postId=String(args.postId||'').trim();
   if(!postId)throw Error('QZONE_POST_ID_REQUIRED');
   return {data:{...publisher.cancel(postId),notice:'只取消了这条还没发出去的草稿；已经发布的内容不会被撤回。'}};
  }
  if(op==='publish'||op==='preview'){
   let result;
   try{
    result=await publisher.publish({content:args.content,visibility:args.visibility,
      images:Array.isArray(args.images)?args.images:[],refs:Array.isArray(args.refs)?args.refs:[],
      groups:Array.isArray(args.groups)&&args.groups.length?args.groups:null,
      postId:String(args.postId||'').trim(),dropFailed:args.dropFailed===true,
      preview:op==='preview',source});
   }catch(error){
    if(/^QZONE_IMAGE_LIMIT/.test(String(error.message||'')))throw Error(error.message);
    throw error;
   }
   const note={
    published:'已经真的发布出去了，回执 tid 在返回里；本条回复不用再复述全文。',
    preview:'这只是预览，还没有发布。',
    waiting_assets:'正文和说明先存着，等图片准备齐了会自动按这条发布，不会先发一条没图的。',
    needs_choice:'有图没准备好，这条还没发。可以换一张（重新给 images）、等一会儿、明确 dropFailed=true 用现有的图或纯文字发，或者这次不发——四个都由你定。',
    duplicate:'这条内容和最近发过的重复，宿主没有重发。',
    uncertain:'提交结果没确认到，先去空间看一眼，不要直接重发。',
    partial:'只有一部分分组发出去了，没发的按返回里的原因处理。'
   }[result.status]||'';
   return {data:{...result,notice:note}};
  }
  throw Error('QZONE_OPERATION_INVALID');
 }
 async request(context,call,kind,args,prepare){
  const {event,chat}=this.owner(context,call),db=this.init(),actor=String(event.user_id),source=String(event.message_id);
  if(args.operation==='prepare'){
   const payload=await prepare();
   const existing=db.prepare("SELECT * FROM qq_extension_approvals WHERE chat=? AND actor=? AND kind=? AND source_id=? AND payload=? AND state='pending' AND expires>?")
    .get(chat,actor,kind,source,JSON.stringify(payload),Date.now());
   const id=existing?.id||randomUUID();
   if(!existing){
    db.prepare("UPDATE qq_extension_approvals SET state='superseded' WHERE chat=? AND actor=? AND kind=? AND state='pending'").run(chat,actor,kind);
    db.prepare('INSERT INTO qq_extension_approvals(id,chat,actor,kind,source_id,expires,state,payload) VALUES(?,?,?,?,?,?,?,?)')
     .run(id,chat,actor,kind,source,Date.now()+5*60000,'pending',JSON.stringify(payload));
   }
   return {data:{status:'awaiting_confirmation',approvalId:id,preview:payload,expiresSeconds:300,notice:'请把预览准确展示给主人；需主人下一条消息明确确认，再调用confirm。尚未执行。'}};
  }
  const row=args.approvalId?db.prepare('SELECT * FROM qq_extension_approvals WHERE id=? AND chat=? AND actor=? AND kind=?').get(args.approvalId,chat,actor,kind):
   db.prepare("SELECT * FROM qq_extension_approvals WHERE chat=? AND actor=? AND kind=? AND state='pending' ORDER BY rowid DESC LIMIT 1").get(chat,actor,kind);
  if(!row)throw Error('APPROVAL_NOT_FOUND');
  if(args.operation==='pending')return {data:{approvalId:row.id,status:row.state,preview:JSON.parse(row.payload)}};
  if(args.operation==='cancel'){if(row.state!=='pending')throw Error('APPROVAL_NOT_PENDING');db.prepare("UPDATE qq_extension_approvals SET state='cancelled' WHERE id=?").run(row.id);return {data:{status:'cancelled'}};}
  if(args.operation!=='confirm'||!args.approvalId)throw Error('APPROVAL_ID_REQUIRED');
  if(row.state==='completed')return {data:{status:'completed',...JSON.parse(row.result),reused:true}};
  if(row.state!=='pending')throw Error('PREVIOUS_RESULT_UNCERTAIN');
  if(row.expires<Date.now())throw Error('APPROVAL_EXPIRED');
  const text=(event.message||[]).filter(x=>x.type==='text').map(x=>x.data?.text||'').join('');
  const confirmation=/^(?:我)?(?:确认(?:发布|发送|修改|更改|设置|更换头像)?(?:这条|这个|这次|吧)?|同意(?:发布|修改|设置)?|可以发(?:布)?|就这样(?:发|改)?|就按这个(?:发|改)?|改吧|换吧)(?:[，,\s]*[a-f0-9-]{36})?[。！!\s]*$/;
  if(source===row.source_id||!confirmation.test(text.trim()))throw Error('FRESH_OWNER_CONFIRMATION_REQUIRED');
  const payload=JSON.parse(row.payload);
  this.guard(context,call);
  if(db.prepare("UPDATE qq_extension_approvals SET state='sending' WHERE id=? AND state='pending'").run(row.id).changes!==1)throw Error('PREVIOUS_RESULT_UNCERTAIN');
  try {
   const result=await this.commit(kind,payload,chat,context,call);
   db.prepare("UPDATE qq_extension_approvals SET state='completed',result=? WHERE id=?").run(JSON.stringify(result),row.id);
   return {data:{status:'completed',...result}};
  }catch(error){db.prepare("UPDATE qq_extension_approvals SET state='uncertain' WHERE id=?").run(row.id);throw error;}
 }
 async commit(kind,payload,chat,context,call){
  const api=this.bot.api;
  if(kind==='qzone'){
   const images=payload.imageIds.map(id=>this.image(chat,id));
   this.guard(context,call);
   const result=await api.call('send_qzone_msg',{content:payload.content,images,ugc_right:{public:1,friends:4,self:64}[payload.visibility]});
   if(!result?.tid)throw Error('QZONE_RESULT_UNCONFIRMED');
   return {tid:String(result.tid),visibility:payload.visibility};
  }
  const {field,value}=payload;let result;
  if(field==='signature')result=await api.call('set_self_longnick',{longNick:value});
  if(field==='nickname'||field==='sex'){
   const current=await api.call('get_login_info');this.guard(context,call);
   result=await api.call('set_qq_profile',field==='nickname'?{nickname:value}:{nickname:current.nickname,sex:Number(value)});
  }
  if(field==='avatar')result=await api.call('set_qq_avatar',{file:this.image(chat,value)});
  if(field==='status')result=await api.call('set_online_status',{status:{online:10,away:30,busy:50,dnd:70,invisible:40}[value],ext_status:0,battery_status:0});
  if(result?.result!==undefined&&![0,true].includes(result.result))throw Error('ACCOUNT_UPDATE_REJECTED');
  return {field,value,status:'updated'};
 }
 async call(name,args,context,call){

  const autonomous=context._autonomy?.verified===true;
  const {event,chat}=autonomous?{event:null,chat:'autonomous'}:this.guard(context,call),b=this.bot;
  if(name==='qq_qzone')return this.qzone(args,context,call,{event,chat,autonomous});
  if(name==='qq_account'){
   if(args.operation==='read'){
    const login=await b.api.call('get_login_info'),info=await b.api.call('get_stranger_info',{user_id:Number(b.cfg.botQQ)});
    return {data:{userId:String(login.user_id),nickname:login.nickname,signature:info.long_nick||info.signature||'',sex:info.sex,level:info.qqLevel||info.level}};
   }
   return this.request(context,call,'account',args,async()=>{
    const {field}=args,value=String(args.value??'').trim();
    if(!['nickname','signature','sex','avatar','status'].includes(field))throw Error('ACCOUNT_FIELD_INVALID');
    if((field==='nickname'&&(!value||value.length>40))||(field==='signature'&&value.length>240))throw Error('ACCOUNT_VALUE_INVALID');
    if(field==='sex'&&!['0','1','2'].includes(value))throw Error('ACCOUNT_VALUE_INVALID');
    if(field==='status'&&!['online','away','busy','dnd','invisible'].includes(value))throw Error('ACCOUNT_VALUE_INVALID');
    if(field==='avatar')this.image(chat,value);
    return {field,value};
   });
  }
  if(name==='qq_reaction'){
   const record=(context.recentMessages||[]).find(m=>m.id===args.messageId||m.id===`${chat}:${args.messageId}:user`||m.id===`${chat}:${args.messageId}:assistant`);
   if(!record)throw Error('REACTION_MESSAGE_NOT_IN_CONTEXT');
   const raw=record.id.slice(chat.length+1).split(':')[0];if(!/^-?\d+$/.test(raw))throw Error('REACTION_MESSAGE_INVALID');
   if(!['👍','😂','❤️','👀','🤔','😅','😮','😡'].includes(args.emoji))throw Error('REACTION_EMOJI_INVALID');
   const emojiId=String(args.emoji.codePointAt(0)),key=`reaction:${chat}:${event.message_id}:${raw}:${emojiId}:${!!args.cancel}`;
   return this.once(key,async()=>{
     await this.pace(`reaction:${chat}`,2);this.guard(context,call);
    await b.api.call('set_msg_emoji_like',{message_id:Number(raw),emoji_id:emojiId,set:!args.cancel});
    return {data:{status:args.cancel?'cancelled':'completed',messageId:raw,emoji:args.emoji},patch:{_qqActionSent:true}};
   });
  }
  if(name==='qq_favorites'){
   if(!this.favoriteAt||Date.now()-this.favoriteAt>5*60000){
    const urls=await b.api.call('fetch_custom_face',{count:200});this.favorites.clear();
    for(const [index,url] of (Array.isArray(urls)?urls:[]).entries())if(typeof url==='string'&&/^https?:\/\//.test(url)){
     const id='fav_'+createHash('sha256').update(url).digest('hex').slice(0,20);this.favorites.set(id,{url,label:`QQ收藏表情 ${index+1}`});
    }
    this.favoriteAt=Date.now();
   }
   if(args.operation==='list')return {data:{total:this.favorites.size,items:[...this.favorites].slice(args.offset||0,(args.offset||0)+(args.limit||12)).map(([id,x])=>({id,label:x.label,description:'尚未识别，先show查看再选用'}))}};
   const item=this.favorites.get(args.id);if(!item)throw Error('FAVORITE_ID_NOT_FOUND');
   const intake=await b.media.ingest({...event,group_id:chat,message:[{type:'image',data:{url:item.url}}]});
   const image=intake.items[0];if(!image)throw Error('FAVORITE_IMAGE_UNAVAILABLE');
   if(args.operation==='show')return {data:{id:args.id,imageId:image.id,label:item.label},images:b.media.attachments(chat,[image.id])};
   if(args.operation==='send'){
    b.media.feedExisting(chat,[image.id],item.label,b.cfg.botQQ);
    return {data:{status:'prepared',imageId:image.id},patch:{imageId:image.id}};
   }
   throw Error('FAVORITE_OPERATION_INVALID');
  }
  if(name==='qq_voice')return this.voice(args,context,call);
  throw Error('QQ_TOOL_UNKNOWN');
 }
 async voice(args,context,call){
  const {event,chat}=this.guard(context,call),b=this.bot,isGroup=event.message_type==='group';
  if(b.cfg.voiceOutput?.allowBuiltin!==true||['singing','cover','long'].includes(args.mode)){
   const settings=b.cfg.voiceOutput||{};
   const singingConfig=settings.singing||{};
   const singingService=this.singingService||new FeiyuSingingService(singingConfig);
   if(args.operation==='voices'){
    let singing=singingService.status();
    try{singing={...singing,...await singingService.capabilities()};}
    catch(error){singing={...singing,ready:false,lastError:String(error.message||error)};}
    const speech=this.voiceSynthesizer?.status?.()||{provider:settings.provider||'qwen3-tts',ready:false};
    return {data:{
     ...speech,ready:speech.ready===true||singing.ready===true,speech,singing,characters:[],modes:['speech','long','singing','cover'],
     limits:{speechChars:Number(settings.maxChars)||600,longChars:Number(settings.longVoiceMaxChars)||4000,longSeconds:Number(settings.longVoiceMaxSeconds)||300},
     notice:'speech和long使用小肥龙语音音色；singing使用独立歌声服务，失败时不会回退成朗读。'
    }};
   }


   if(!['send','search'].includes(args.operation))throw Error('VOICE_OPERATION_INVALID');
   if(args.operation==='search'){
     const singingConfig0=this.bot.cfg?.voiceOutput?.singing||{};
     const query=String(args.song||args.text||'').trim();
     if(!query)throw Error('VOICE_TEXT_INVALID');
     const songs=singingConfig0.songs||{};
     const matched=selectSingingSong(query,songs);
     const catalog=Object.entries(songs).slice(0,20).map(([id,item])=>({id,title:item.title,
       aliases:item.aliases||[],artists:item.sourceArtists||[],hasCover:!!item.coverSource,
       sections:Object.keys(item.sections||{})}));
     let candidates=[];
     if(singingConfig0.sourceResolver?.enabled===true){
       this.sourceResolver??=new MusicfoxSourceResolver(singingConfig0.sourceResolver);
       try{
         const found=await this.sourceResolver.search(query,{artist:String(args.artist||'')});
         candidates=(found.candidates||[]).map(x=>({id:x.id||'',title:x.title,artists:x.artists||[]}));
         if(found.status==='ready')candidates.unshift({id:String(found.id||''),title:found.title,artists:found.artists||[]});
       }catch(error){
         return {data:{status:'unavailable',query,error:String(error.message||'').split(':')[0],
           notice:'音源接口暂时不可用；不能凭歌名编造音频或链接。'}};
       }
     }
     return {data:{status:matched||candidates.length?'found':'empty',query,
       matched:matched?{id:matched.id,title:matched.title,aliases:matched.aliases||[]}:null,
       catalog,candidates,
       notice:'matched 是本地目录里已确认可用的歌（send 时传 songId）；candidates 是音源接口的候选（send 时传 sourceId=netease-<id>）。id 必须原样使用，不能自己编；拿不准就先把候选念给对方确认。'}};
   }
   const mode=args.mode||'speech';
   if(!['speech','long','singing','cover'].includes(mode))throw Error('VOICE_MODE_INVALID');
   const text=String(args.text||'').trim();
   if(mode==='singing'||mode==='cover'){
    if(!args.song?.trim()&&!args.lyrics?.trim()&&!text)throw Error('VOICE_TEXT_INVALID');
    if(!singingConfig.enabled)throw Error('VOICE_SINGING_UNAVAILABLE');
    if(String(args.lyrics||'').length>Number(singingConfig.maxChars||300))throw Error('VOICE_TEXT_INVALID');
    if((singingConfig.provider||'')!=='feiyu-voice-service')throw Error('VOICE_SINGING_BACKEND_REQUIRED');
    this.singingService=singingService;
    return this.singingVoice(args,{event,chat,context,call,singingConfig,service:singingService});
   }
   if(!text)throw Error('VOICE_TEXT_INVALID');
   if(mode==='speech'&&text.length>Number(settings.maxChars||600))throw Error('VOICE_TEXT_INVALID');
   if(mode==='long'&&text.length>Number(settings.longVoiceMaxChars||4000))throw Error('VOICE_TEXT_INVALID');
   if(settings.enabled!==true)throw Error('CUSTOM_VOICE_DISABLED');
   if(!['qwen3-tts','breeze-tts-2'].includes(settings.provider||'qwen3-tts'))throw Error('CUSTOM_VOICE_PROVIDER_UNSUPPORTED');
   if(!this.voiceSynthesizer)this.voiceSynthesizer=settings.provider==='breeze-tts-2'?new BreezeVoiceSynthesizer(settings):new QwenVoiceSynthesizer(settings);
   return this.once(`voice:${chat}:${event.message_id}:${mode}:${createHash('sha256').update(text).digest('hex')}`,async()=>{
    await this.pace(`voice:${mode}:${chat}`,2);


     const singingWords=/唱|唱出来|歌声|旋律|音高|高音|低音|哼歌|歌唱/u;
     const instruction=mode==='speech'&&singingWords.test(String(args.instruction||''))
      ? '自然放松地说话，语速适中，句尾自然收住。'
      : args.instruction;
    const audio=mode==='long'
      ? await this.voiceSynthesizer.synthesizeLong(text,{instruction})
      : await this.voiceSynthesizer.synthesize(text,{instruction});
    this.guard(context,call);
    const message=[{type:'record',data:{file:pathToFileURL(audio.file).href}}];
    const result=isGroup
     ? await b.api.call('send_group_msg',{group_id:Number(chat),message})
     : await b.api.call('send_private_msg',{user_id:Number(event.user_id),message});
    if(result?.message_id===undefined||result?.message_id===null)throw Error('VOICE_SEND_UNCONFIRMED');


    b.recordOutgoingText?.(chat,{messageId:result.message_id,text:`[${mode==='long'?'长语音':'语音'}] ${text}`.trim(),data:{_voice:true,mode}});
    return {data:{
     status:'completed',
     mode,
     provider:audio.provider||'qwen3-tts',
     messageId:String(result.message_id),
     sampleRate:audio.sampleRate,
     durationSeconds:audio.durationSeconds,
     chunks:audio.chunks,
     notice:'语音条已提交给QQ。'
    },patch:{_qqActionSent:true}};
   });
  }

  if(!isGroup){
   if(args.operation==='voices')return {data:{provider:'windows-local',characters:[],notice:'QQ AI音色接口仅支持群聊。私聊可用本机中文语音，不会借其他群生成。'}};
   if(args.characterId)throw Error('QQ_AI_VOICE_GROUP_ONLY');
   if(!args.text?.trim()||args.text.length>600)throw Error('VOICE_TEXT_INVALID');
   return this.once(`voice:${chat}:${event.message_id}`,async()=>{
     await this.pace(`voice:${chat}`,2);
    const synthesizeLocalSpeech=this.localSpeech||(await import('./speech-output.mjs')).synthesizeLocalSpeech;
    const audio=await synthesizeLocalSpeech(args.text);this.guard(context,call);
    const result=await b.api.call('send_private_msg',{user_id:Number(event.user_id),message:[{type:'record',data:{file:pathToFileURL(audio).href}}]});


    if(result?.message_id===undefined||result?.message_id===null)throw Error('VOICE_SEND_UNCONFIRMED');
    b.recordOutgoingText?.(chat,{messageId:result.message_id,text:`[语音] ${args.text}`.trim(),data:{_voice:true,mode:'local'}});
    return {data:{status:'completed',provider:'windows-local',messageId:String(result.message_id)},patch:{_qqActionSent:true}};
   });
  }
  let cached=this.voices.get(chat);
  if(!cached||Date.now()-cached.at>10*60000){
   const raw=await b.api.call('get_ai_characters',{group_id:chat,chat_type:1});
   const characters=(raw||[]).flatMap(x=>x.characters||[]).filter(x=>x.character_id&&x.character_name)
    .map(x=>({id:String(x.character_id),name:x.character_name}));
   cached={at:Date.now(),characters};this.voices.set(chat,cached);
  }
  if(args.operation==='voices')return {data:{provider:'qq-ai',characters:cached.characters}};
  if(!args.text?.trim()||args.text.length>600)throw Error('VOICE_TEXT_INVALID');
  const character=cached.characters.find(x=>x.id===args.characterId);if(!character)throw Error('VOICE_CHARACTER_NOT_AVAILABLE');
  return this.once(`voice:${chat}:${event.message_id}`,async()=>{
    await this.pace(`voice:${chat}`,2);this.guard(context,call);
   await b.api.call('send_group_ai_record',{group_id:chat,character:character.id,text:args.text.trim()});
   return {data:{status:'completed',provider:'qq-ai',character},patch:{_qqActionSent:true}};
  });
 }
 async singingVoice(args,{event,chat,context,call,singingConfig,service}){
  const b=this.bot,isGroup=event.message_type==='group';
  const text=String(args.text||'').trim(),song=String(args.song||'').trim(),explicitLyrics=String(args.lyrics||'').trim();


  const spoken=extractSongRequest(text||explicitLyrics);
  const namedSong=!!(song||spoken.title);
  let request=song||spoken.title||text;
  let requestedArtist=args.artist||(song?'':spoken.artist);
  const requestedMode=String(args.mode||'singing');
  const section=args.section||context.singingRequest?.section||'selected';

  const pickedId=String(args.songId||'').trim();
  const pickedSource=String(args.sourceId||'').trim();
  let matched=pickedId?(singingConfig.songs||{})[pickedId]||null:selectSingingSong(request,singingConfig.songs||{});
  if(pickedId&&!matched)throw Error('VOICE_SONG_ID_UNKNOWN');
  if(song&&!matched&&spoken.title&&spoken.title!==song){
   request=spoken.title;requestedArtist=args.artist||spoken.artist;
   matched=selectSingingSong(request,singingConfig.songs||{});
  }
  if(namedSong&&!matched&&singingConfig.sourceResolver?.enabled===true){
   this.sourceResolver??=new MusicfoxSourceResolver(singingConfig.sourceResolver);
   let source;
   try{
    source=pickedSource
      ?(typeof this.sourceResolver.resolveById==='function'
        ?await this.sourceResolver.resolveById(pickedSource)
        :await this.sourceResolver.resolve(request,{artist:requestedArtist||''}))
      :await this.sourceResolver.resolve(request,{artist:requestedArtist||''});
   }
   catch(error){
    const code=String(error?.message||'MUSIC_SOURCE_UNAVAILABLE').split(':')[0].slice(0,120);
    return {data:{status:'unavailable',song:request,error:code,
     notice:`完整原唱音源解析失败（${code}）。没有生成随机旋律、朗读或试听片段。`}};
   }
   if(source.status!=='ready')return {data:{status:source.status,song:request,
    candidates:source.candidates||null,
    source:source.song?{title:source.song.title,artists:source.song.artists}:null,notice:source.notice}};
   const id='netease-'+source.id,half=source.durationSeconds/2;
   matched={id,title:source.title,aliases:[request],sourceArtists:source.artists,
    lyricsFile:source.lyricsFile||'',lyricsLineCount:Number(source.lyricsLineCount)||0,
    coverSource:path.relative(service.config.coverRoot,source.file),coverStart:0,
    coverDuration:Math.min(60,source.durationSeconds),preferPreRendered:false,separateMix:true,
    separationBackend:'msst',mixProfile:'lowband-safe',targetLufs:-14,
    sections:{second_half:{coverStart:half,coverDuration:Math.min(300,half),preferPreRendered:false}}};
   service.config.songs={...service.config.songs,[id]:matched};request=id;
  }
  if(section!=='selected'&&matched&&matched.preferPreRendered===true&&!matched.sections?.[section]){


    return {data:{status:'section_unavailable',section,song:matched.title||request,
      availableSections:Object.keys(matched.sections||{}),
      notice:`这一首目前只保存了选定的一段（约 ${Math.round(Number(matched.coverDuration)||0)} 秒），没有单独的${section==='second_half'?'后半段':'其他段落'}。不能拿它冒充，需要的话得先准备对应片段。`}};
  }
  if(namedSong&&!matched)return {data:{status:'needs_source',song:request,
   notice:'这首歌尚未配置原唱音源或正式乐谱。没有生成或发送语音；请提供可用的原唱音频，不能把歌名当歌词或用随机旋律冒充原曲。'}};


  if(requestedMode==='singing'&&!matched)return {data:{status:'needs_score',song:request,
   lyrics:explicitLyrics||text,
   notice:'没有已确认的乐谱或原唱音源，不能从歌词临时编一条旋律来冒充目标歌曲。请提供 ABC/MIDI 乐谱或原唱片段。'}};
  const lyrics=explicitLyrics||(matched?'':text);
  if(lyrics.length>Number(singingConfig.maxChars||300))throw Error('VOICE_TEXT_INVALID');


  const cacheFingerprint=[request,lyrics,section,requestedMode,
    String(singingConfig.coverVoice||''),String(singingConfig.coverPitchMode||''),
    String(singingConfig.svcBackend||''),String(singingConfig.svcSteps||''),
    String(singingConfig.svcCfg||''),String(singingConfig.svcPasses||''),
    SINGING_CACHE_VERSION];
  const key=`voice:${chat}:${event.message_id}:singing:${createHash('sha256').update(JSON.stringify(cacheFingerprint)).digest('hex')}`;
  return this.once(key,async()=>{
    await this.pace(`voice:singing:${chat}`,2);
   const useCover=requestedMode==='cover'||!!matched?.coverSource;
   const audio=await (useCover
    ? service.synthesizeCover({
       song:request,
       ...(section!=='selected'?{section}:{}),
       sourceFile:matched?.coverSource||'',
       start:Number(matched?.coverStart)||0,
       duration:Number(matched?.coverDuration)||Number(singingConfig.maxSeconds)||300,
       svcBackend:singingConfig.svcBackend||'soulx',
       svcSteps:Number(singingConfig.svcSteps)||32,
       svcCfg:Number(singingConfig.svcCfg)||3,
       svcPasses:Number(singingConfig.svcPasses)||2,
       separateMix:matched?.separateMix===true,
       separationBackend:matched?.separationBackend||singingConfig.separationBackend||'msst',
       mixProfile:matched?.mixProfile||'standard',
       targetLufs:Number(matched?.targetLufs)||-14,
      })
    : service.synthesize({song:matched?request:'',text:lyrics,lyrics,title:matched?.title||song||spoken.title}));
   this.guard(context,call);
   const message=[{type:'record',data:{file:pathToFileURL(audio.file).href}}];
   const result=isGroup
    ? await b.api.call('send_group_msg',{group_id:Number(chat),message})
    : await b.api.call('send_private_msg',{user_id:Number(event.user_id),message});
   if(result?.message_id===undefined||result?.message_id===null)throw Error('VOICE_SEND_UNCONFIRMED');

   b.recordOutgoingText?.(chat,{messageId:result.message_id,
     text:`[${useCover?'翻唱':'歌声'}] ${audio.title||song||request}`.trim(),data:{_voice:true,mode:useCover?'cover':'singing'}});
   return {data:{
    status:'completed',mode:useCover?'cover':'singing',provider:audio.provider,messageId:String(result.message_id),
    song:audio.song,title:audio.title,generatedScore:audio.generatedScore,timingPreserved:audio.timingPreserved||false,
    sourceArtists:matched?.sourceArtists,lyricsSourceSaved:!!matched?.lyricsFile,lyricsLineCount:matched?.lyricsLineCount||0,
    voice:audio.voice||singingConfig.coverVoice||'feiyu',
    svcPasses:audio.soulxPasses,
    pitch:audio.pitch,
    separationBackend:audio.separationBackend,harmonyPreserved:audio.harmonyPreserved===true,
    technicalChecksPassed:audio.technicalChecksPassed===true,
    preRendered:audio.preRendered===true,sourceSha256:audio.sourceSha256,
    section:audio.section||section,sourceStart:audio.sourceStart,sourceDuration:audio.sourceDuration,
    durationSeconds:audio.durationSeconds,notice:'歌声条已提交给QQ。'
   },patch:{_qqActionSent:true}};
  });
 }
 close(){this.voiceSynthesizer?.close?.();this.singingService?.close?.();}
}
