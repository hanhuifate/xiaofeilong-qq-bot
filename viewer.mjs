import { BiliStore } from './bili-store.mjs';
import { BiliAuth } from './bilibili-auth.mjs';
import { BiliIngest } from './bili-ingest.mjs';
import { BiliFeed, loadProfile, saveProfile } from './bili-feed.mjs';
import { BilibiliClient } from './bilibili.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {backfillGroup} from './history.mjs';
import {manageService} from './service.mjs';
import {coverVoiceSettings,saveCoverVoice} from './voice-presets.mjs';
import {gatewayKey} from './agent2api.mjs';
import {routerCatalog} from './context-policy.mjs';
import {decodeVector, projectTo3D, nearestNeighbours, buildEdges, buildSpatialEdges, keyOf} from './vector-space.mjs';
import {resolvePoint, imageFileFor} from './vector-detail.mjs';
import {DEFAULT_LIBRARY_ROOT} from './asset-library.mjs';


async function presenceOf(bot) {
  if (!bot?.api?.call) return {state:'unknown', reason:'NO_CLIENT'};
  if (!bot.ready) return {state:'offline', stateText:'桥接未就绪（或 QQ 未登录）', photo:false};
  const out = {state:'unknown', photo:false, online:null, clients:[], heartbeatAt:Date.now()};
  try {
    const status = await bot.api.call('get_status');
    out.online = status?.online === true;
    out.bridgeOnline = status?.good !== false;
  } catch { out.statusError = 'STATUS_CALL_FAILED'; }
  try {
    const clients = await bot.api.call('get_online_clients');
    const list = Array.isArray(clients) ? clients : clients?.clients ?? [];
    out.clients = list.map(x => String(x?.device_name || x?.device_kind || x?.device || x?.name || '')).filter(Boolean);
  } catch { out.clientsError = 'CLIENTS_CALL_FAILED'; }
  const peers = out.clients.map(x => x.toLowerCase().replace(/\s+/g,'_'));
  out.photo = peers.some(x => /(?:^|_)photo|mobile|iphone|android|phone/.test(x));
  out.state = out.online === true ? 'online' : out.online === false ? 'offline' : 'unknown';
  out.stateText = out.state === 'online'
    ? `QQ 在线${out.clients.length ? `（${out.clients.join('、')}）` : ''}`
    : out.state === 'offline' ? 'QQ 已离线，消息发不出去（会保留待发）' : '在线状态未知（接口没给明确结果）';
  return out;
}


export async function startViewer(root, sessions, memory, port = 6098, wake = null, controls = {}) {
  const tokenFile = path.join(root, 'data', 'viewer-token.txt');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });


  let projectionCache = { key: '', value: null };


  const assetLibraryRoot = controls.assetLibraryRoot || DEFAULT_LIBRARY_ROOT;
  let token;
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!token) { token = randomBytes(32).toString('hex'); fs.writeFileSync(tokenFile, token, { mode: 0o600 }); }
  const secret = Buffer.from(token);
  const server = http.createServer(async(req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (code, type, body) => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'" });
      res.end(body);
    };
    const origin=`http://127.0.0.1:${server.address().port}`;
    if (!['GET','POST'].includes(req.method) || req.headers.host !== `127.0.0.1:${server.address().port}` || req.headers.origin&&req.headers.origin!==origin) return send(403, 'text/plain', 'Forbidden');
    try {
    if (url.pathname.startsWith('/api/')) {
      const supplied = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
      if (supplied.length !== secret.length || !timingSafeEqual(secret, supplied)) return send(401, 'application/json', '{"error":"请双击 查看后台.cmd 打开"}');
      const reply=value=>send(200,'application/json; charset=utf-8',JSON.stringify(value));
      const store=memory.store,bot=controls.bot;
      const chat=url.searchParams.get('chat')||'';
      if(url.pathname==='/api/self'&&req.method==='GET'){
        const self=controls.selfState;
        if(!self)throw Error('自我档案暂不可用');
        const view=self.effective();
        return reply({profile:view,summary:self.promptSummary(),history:self.history(20),
          blocks:self.read().blocks,autonomy:controls.autonomy?.brief?.()||null,
          savedVersion:view.version,runningVersion:controls.runningSelfVersion?.()??null});
      }
      if(req.method==='POST') {
        if(url.pathname==='/api/speech-provider'&&req.headers['content-type']?.startsWith('application/json')){
          let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>1024)throw Error('参数过长');}
          const body=JSON.parse(raw);if(!['qwen3-tts','breeze-tts-2'].includes(body.provider))throw Error('语音引擎无效');
          const file=path.join(root,'config.json'),cfg=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
          cfg.voiceOutput.provider=body.provider;const temp=file+'.'+randomBytes(8).toString('hex')+'.tmp';fs.writeFileSync(temp,JSON.stringify(cfg,null,2)+'\n');fs.renameSync(temp,file);
          store?.audit?.('global','local-panel','speech_provider_changed',{provider:body.provider});
          return reply({ok:true,message:'已保存，请重启回复服务后生效。Breeze 需要先完成安装和试听。'});
        }
        if(url.pathname==='/api/voices'&&req.headers['content-type']?.startsWith('application/json')){
          let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>1024)throw Error('音色参数过长');}
          const body=JSON.parse(raw);
          if(!bot)throw Error('机器人尚未连接');
          const settings=saveCoverVoice(root,bot,body.voiceId,body);
          store?.audit?.('global','local-panel','cover_voice_changed',{voiceId:settings.selected});
          return reply({ok:true,...settings,message:'翻唱音色已保存，下一个翻唱任务生效。'});
        }
        const allowed=new Set(['/api/self','/api/settings','/api/backup','/api/forget','/api/memory-rollback','/api/moderation','/api/budget','/api/doubao','/api/image-generation','/api/qzone-daily','/api/persona','/api/provider','/api/agent2api','/api/model-switch','/api/requests','/api/history','/api/model-check','/api/service','/api/qq-login','/api/bili-login','/api/bili','/api/bili-inbox','/api/video-memory','/api/studio']);
        if(!allowed.has(url.pathname)||!req.headers['content-type']?.startsWith('application/json'))return send(403,'text/plain','Forbidden');
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>32768)return send(413,'text/plain','Request too large');}
        let body;try{body=JSON.parse(raw);}catch{return send(400,'application/json','{"error":"数据格式不正确"}');}
        if(!body||Array.isArray(body)||typeof body!=='object')return send(400,'application/json','{"error":"数据格式不正确"}');
        if(url.pathname==='/api/studio') {


          const studio=controls.studio;
          if(!studio)throw Error('视频工作室尚未接入');
          const id=String(body.id||'').trim();
          const by=String(body.by||'local-panel').slice(0,40);
          const action=String(body.action||'');
          if(action==='create'){
            const out=studio.create({idea:body.idea,ownerChat:by,meta:body.meta||{},
              deadlineAt:Number(body.deadlineAt)||0});
            store?.audit?.('global',by,'studio_create',{jobId:out.job?.id||'', ok:!!out.ok});
            return reply(out);
          }


          if(action==='approve'){
            const out=studio.approve(id,{by:'local-panel',minutes:Number(body.minutes)||120});
            store?.audit?.('global','local-panel','studio_approve',
              {jobId:id, ok:!!out.ok, code:out.code||'', taskId:out.autonomy?.id||''});
            return reply(out);
          }
          if(action==='approval-brief')return reply(studio.approvalBrief(id));


          if(action==='craft'){
            if(!id)throw Error('缺少作业 id');
            const job=studio.get(id);
            if(!job?.ok&&!job?.job)return reply({ok:false,code:'STUDIO_JOB_NOT_FOUND'});
            const runner=controls.studioCraft;
            if(typeof runner!=='function'){
              return reply({ok:false,code:'CRAFT_UNAVAILABLE',
                reason:'没有接上创作执行器（studio.craftEnabled 关着，或没有 spawn 能力）'});
            }
            const out=await runner(id);
            store?.audit?.('global',by,'studio_craft',{jobId:id,ok:!!out?.ok,code:out?.code||''});
            return reply(out||{ok:false,code:'CRAFT_NO_RESULT'});
          }
          if(!id)throw Error('缺少作业 id');
          if(action==='pause')return reply(studio.pause(id,{by,reason:String(body.reason||'').slice(0,200)}));
          if(action==='resume')return reply(studio.resume(id,{by}));
          if(action==='cancel')return reply(studio.cancel(id,{by,reason:String(body.reason||'').slice(0,200)}));
          if(action==='settle-upload'){
            const out=studio.settleUpload(id,{decision:String(body.decision||''),bv:String(body.bv||''),by,
              evidence:String(body.evidence||'').slice(0,200)});
            store?.audit?.('global',by,'studio_settle_upload',{jobId:id,decision:body.decision,ok:!!out.ok});
            return reply(out);
          }
          throw Error('未知的操作');
        }
        if(url.pathname==='/api/bili') {


          if(!store?.db)throw Error('本地记录不可用');
          const bili=controls.biliStore||(controls.biliStore=new BiliStore(store.db,{queue:controls.bot?.embeddingQueue||null}));
          const biliClient=()=>controls.biliClient||new BilibiliClient({cookie:(controls.biliAuth||(controls.biliAuth=new BiliAuth(root))).cookieHeader()});
          const ingest=()=>controls.biliIngest||(controls.biliIngest=new BiliIngest({client:biliClient(),store:bili,recorder:controls.videoMemory||null}));
          if(body.action==='ingest'){
            const result=await ingest().ingest(String(body.input||''),{share:!!body.share});
            store?.audit?.('global','local-panel','bili_ingest',{bvid:result.bvid,skipped:result.skipped});
            return reply({ok:true,...result});
          }
          if(body.action==='share'){
            const result=bili.queueShare({bvid:body.bvid,page:Number(body.page)||1,title:String(body.title||''),reason:String(body.reason||'面板标记')});
            store?.audit?.('global','local-panel','bili_share_queued',{bvid:body.bvid,queued:result.queued});
            return reply({ok:true,...result});
          }
          if(body.action==='decide-share'){
            const result=bili.decideShare(String(body.id||''),String(body.status||''),String(body.note||''));
            store?.audit?.('global','local-panel','bili_share_decided',result);
            return reply({ok:true,...result,delivery:'仅记录状态，本机不会发送 QQ 消息'});
          }
          if(body.action==='interest-save'){
            const saved=saveProfile(root,body.profile||body);
            if(controls.selfState){
              const state=controls.selfState.read();
              await controls.selfState.update({
                interests:[...saved.likes.map(text=>state.interests.find(x=>x.text===text&&x.kind!=='dislike')||{text,kind:'long_term',source:'owner'}),...state.interests.filter(x=>x.kind==='dislike'&&!saved.likes.includes(x.text))],
                blocks:saved.blocks.map(text=>state.blocks.find(x=>x.text===text)||{text,source:'owner'})
              },{by:'owner',reason:'面板修改兴趣偏好'});
              await controls.onSelfUpdated?.();
            }
            store?.audit?.('global','local-panel','bili_interest_saved',{likes:saved.likes.length,blocks:saved.blocks.length});
            return reply({ok:true,profile:saved});
          }
          if(body.action==='feed-preview'||body.action==='browse'){
            const feed=new BiliFeed({client:biliClient(),store:bili,ingest:ingest(),profile:loadProfile(root,{interests:controls.selfState?.effective()})});
            const topics=Array.isArray(body.topics)?body.topics.map(String):String(body.topics||'').split(/[,，、\s]+/).filter(Boolean);
            const maxDurationSec=Math.max(0,Math.min(3600,Math.round(Number(body.minutes)||0)*60));
            const wanted=Number(body.count);
            const limit=Number.isFinite(wanted)&&wanted>0?Math.max(1,Math.min(8,Math.round(wanted))):undefined;
            if(body.action==='feed-preview')return reply({ok:true,...await feed.preview({pageSize:Number(body.pageSize)||20,
              topics,limit,maxDurationSec})});
            const result=await feed.browse({limit:Number(body.limit)||undefined,bvids:Array.isArray(body.bvids)?body.bvids.map(String):[],
              topics,maxDurationSec});
            store?.audit?.('global','local-panel','bili_browse',{watched:result.watched.length});
            return reply({ok:true,...result});
          }
          if(body.action==='watch-start'||body.action==='watch-stop'){


            const watch=controls.biliWatch;
            if(!watch)throw Error('刷视频服务还没启动，等回复服务连上后再试');
            if(body.action==='watch-stop'){
              const result=watch.stop('panel');
              store?.audit?.('global','local-panel','bili_watch_stop',{ok:result.ok,reason:result.reason});
              return reply({ok:true,...result});
            }
            const topics=Array.isArray(body.topics)?body.topics.map(String):String(body.topics||'').split(/[,，、\s]+/).filter(Boolean);
            const started=await watch.start({count:body.count,topics,source:'panel',chat:'',notify:false,
              maxDurationSec:Math.max(0,Math.min(3600,Math.round(Number(body.minutes)||0)*60)),
              bvids:Array.isArray(body.bvids)?body.bvids.map(String):[]});
            store?.audit?.('global','local-panel','bili_watch_start',{ok:started.ok,total:started.total||0});
            return reply({ok:true,...started});
          }
          if(body.action==='search'){
            const items=await ingest().search(String(body.query||''),{limit:Number(body.limit)||8});
            return reply({ok:true,results:items});
          }
          throw Error('未知的 B站操作');
        }
        if(url.pathname==='/api/bili-login') {


          const auth=controls.biliAuth||(controls.biliAuth=new BiliAuth(root));
          const result=await auth.act(body.action,body||{});
          store?.audit?.('global','local-panel','bili_login_action',{action:body.action,state:result?.state||''});
          return reply(result);
        }
        if(url.pathname==='/api/qq-login') {
          if(!controls.qqLogin)throw Error('QQ 登录管理尚未启动');
          const result=await controls.qqLogin.act(body.action,body);
          store?.audit?.('global','local-panel','qq_login_action',{action:body.action,enabled:body.enabled});return reply(result);
        }
        if(url.pathname==='/api/service')return reply(await manageService(root,body.action||'Status'));
        if(url.pathname==='/api/model-check') {
          if(!controls.onModelCheck)throw Error('模型检查未接入');
          return reply(await controls.onModelCheck());
        }
        if(url.pathname==='/api/history') {
          if(!bot||!/^\d{5,12}$/.test(body.chat||''))throw Error('请选择群聊');
          const groups=await bot.api.call('get_group_list');
          if(!groups.some(x=>String(x.group_id)===body.chat))throw Error('机器人不在这个群里');
          const result=await backfillGroup(bot,body.chat,40);return reply({ok:true,message:`已补录 ${result.added} 条消息，没有执行历史消息里的请求。`});
        }
        if(url.pathname==='/api/requests') {
          const owner=bot?.moderation.settings().owners[0];if(!owner)throw Error('请先配置主人QQ号');
          const event={self_id:Number(bot.cfg.botQQ),user_id:Number(owner),message_type:'private',_private:true};
          let decision;
          if(body.operation==='propose') {
            const context=await bot.moderation.context(event),item=context.requests?.find(x=>x.request_key===body.requestKey);
            if(!item||typeof body.approve!=='boolean')throw Error('申请不存在或已经处理');
            decision={operation:'propose',kind:item.type==='friend'?'friend_request':'group_request',requestKey:item.request_key,approve:body.approve};
          } else if(['confirm','cancel'].includes(body.operation)&&typeof body.approvalId==='string'&&body.approvalId)decision={operation:body.operation,approvalId:body.approvalId};
          else throw Error('请选择明确的申请操作');
          const result=await bot.moderation.decision(event,decision),context=await bot.moderation.context(event);
          if(body.operation==='propose'&&!context.pending)throw Error(result?.text||'未创建待确认操作');
          return reply({ok:true,message:result?.text,pending:context.pending||null});
        }
        if(url.pathname==='/api/backup') {
          if(!store)throw Error('尚未启用 SQLite 存储');
          const file=await store.backup();return reply({ok:true,file:path.basename(file)});
        }
        if(url.pathname==='/api/settings') {
          if(!store||!/^global$|^(?:private:)?\d+$/.test(body.chat||''))throw Error('请选择有效的对话');
          if(typeof body.paused==='boolean')store.setting(body.chat,'paused',body.paused);
          const social=store.setting(body.chat,'social')||{};
          for(const key of ['activeMode','proactiveEnabled','avatarRecognitionEnabled'])if(typeof body[key]==='boolean')social[key]=body[key];
          for(const [key,min,max] of [['proactiveCooldownSeconds',5,600],['maxProactivePerHour',1,120],['evaluationIntervalSeconds',5,600],['minIntervalSeconds',5,600]])if(body[key]!==undefined){if(!Number.isInteger(body[key])||body[key]<min||body[key]>max)throw Error('接话频率超出允许范围');social[key]=body[key];}
          if(body.quietHours!==undefined){if(!Array.isArray(body.quietHours)||body.quietHours.length!==2||body.quietHours.some(x=>!Number.isInteger(x)||x<0||x>23))throw Error('安静时段必须是 0 到 23 的两个小时');social.quietHours=body.quietHours;}
          store.setting(body.chat,'social',social);
          if(body.sharedSources!==undefined){if(!Array.isArray(body.sharedSources)||body.sharedSources.some(x=>!/^\d{5,12}$/.test(String(x))))throw Error('共享来源请填写群号');store.setting(body.chat,'sharedSources',[...new Set(body.sharedSources.map(String))]);}
          store.audit(body.chat,'local-panel','settings_changed',{...body});return reply({ok:true});
        }
        if(url.pathname==='/api/qzone-daily') {
          if(!bot?.qzoneDaily)throw Error('每晚说说服务尚未接入');
          const settings=bot.qzoneDaily.saveSettings(body);
          return reply({ok:true,settings,status:bot.qzoneDaily.status(),message:'设置已保存。固定的每晚自动草稿已停用，说说改由她自己决定。'});
        }
        if(url.pathname==='/api/bili-inbox') {
          if(!controls.bot?.biliInbox)throw Error('收件箱尚未接入');
          const inbox=controls.bot.biliInbox;
          if(body.action==='sync'){
            const result=await inbox.sync();
            return reply({ok:true,...result,summary:inbox.summary()});
          }
          if(body.action==='mark'){
            if(body.id)inbox.markNotification(body.id,body.status||'considered',body.note||'');
            else if(body.talkerId)inbox.markDmSession(body.talkerId,body.status||'considered',body.note||'');
            else throw Error('请指定要标记的通知或会话');
            return reply({ok:true,summary:inbox.summary()});
          }
          if(body.action==='dm-history'){

            return reply({ok:true,messages:inbox.dmHistory(body.talkerId,{limit:body.limit||30})});
          }
          throw Error('收件箱操作不正确');
        }
        if(url.pathname==='/api/video-memory') {

          const vm=controls.videoMemory;
          if(!vm)throw Error('视频记忆尚未接入');
          const action=String(body.action||'');
          if(action==='note-update'){
            const result=vm.updateNote(String(body.id||''),{text:String(body.text||''),kind:String(body.kind||''),reason:String(body.reason||'面板纠错')});
            store?.audit?.('global','local-panel','video_note_updated',{id:String(body.id||''),changed:result.changed});
            return reply({ok:true,...result});
          }
          if(action==='note-delete'){
            const id=String(body.id||'');
            const result=vm.deleteNote(id,{reason:String(body.reason||'面板删除')});
            const posts=controls.qzonePublisher?.references?.({kind:'video_note',id})||[];
            store?.audit?.('global','local-panel','video_note_deleted',{id,posts:posts.length});
            return reply({ok:true,...result,posts,
              message:posts.length?`笔记已删除；有 ${posts.length} 条已发布的说说引用过它，已发布内容不会自动撤回。`:'笔记已删除，没有说说引用它。'});
          }
          throw Error('未知的视频记忆操作');
        }
        if(url.pathname==='/api/forget') {
          if(!store||! /^(?:private:)?\d+$/.test(body.chat||''))throw Error('请选择有效的对话');
          if(body.user&&!/^\d{5,12}$/.test(body.user))throw Error('QQ号格式不正确');
          if(body.confirm!==body.chat)throw Error('删除尚未确认');
          await bot?.forgetConversation(body.chat,body.user||null);
          store.audit(body.chat,'local-panel','memory_deleted',{user:body.user||'all'});return reply({ok:true});
        }
        if(url.pathname==='/api/memory-rollback') {
          if(!store||! /^(?:private:)?\d+$/.test(body.chat||'')||!/^[a-f0-9]{64}$/.test(body.memoryId||''))throw Error('记忆回滚参数不正确');
          if(body.confirm!==body.memoryId)throw Error('回滚尚未确认');
          return reply({ok:true,...store.rollbackMemory(body.chat,body.memoryId,'local-panel')});
        }
        if(url.pathname==='/api/moderation') {
          if(!bot)throw Error('机器人未连接');
          if(!Array.isArray(body.owners)||body.owners.some(x=>!/^\d{5,12}$/.test(String(x))))throw Error('主人QQ号格式不正确');
          const value={...bot.moderation.settings(),owners:[...new Set(body.owners.map(String))]};
          for(const key of ['enabled','dryRun'])if(typeof body[key]==='boolean')value[key]=body[key];
          const target=bot.moderation.settingsFile,temp=target+'.tmp';fs.writeFileSync(temp,JSON.stringify(value,null,2));fs.renameSync(temp,target);
          store?.audit('global','local-panel','moderation_settings_changed',{ownerCount:value.owners.length,enabled:value.enabled,dryRun:value.dryRun});
          return reply({ok:true});
        }
        if(url.pathname==='/api/budget') {
          if(!store||!controls.budget)throw Error('预算系统未启用');
          const value={...controls.budget.settings};
          for(const key of ['maxHourlyTokens','maxDailyTokens','maxDailyCost','inputPerMillion','cachedPerMillion','outputPerMillion'])if(body[key]!==undefined){if(!Number.isFinite(body[key])||body[key]<0||body[key]>1e10)throw Error('预算必须是非负数');value[key]=body[key];}
          if(typeof body.enabled==='boolean')value.enabled=body.enabled;
          if(value.maxDailyCost>0&&!(value.inputPerMillion>0||value.outputPerMillion>0))throw Error('启用费用限额前请先填写参考单价');
          store.setting('global','budget',value);controls.budget.settings=value;return reply({ok:true});
        }
        if(url.pathname==='/api/self') {
          const self=controls.selfState;
          if(!self)throw Error('自我档案暂不可用');
          const action=String(body.action||'');
          if(action==='update'){
            const patch={};
            for(const key of ['selfDescription','interests','exploration','blocks','habits'])if(body[key]!==undefined)patch[key]=body[key];
            const result=await self.update(patch,{by:'owner',reason:String(body.reason||'面板修改')});
            await controls.onSelfUpdated?.();
            return reply({ok:true,...result,profile:self.effective()});
          }
          if(action==='rollback'){
            const result=await self.rollback(Number(body.version||0),{by:'owner',reason:String(body.reason||'面板回滚')});
            await controls.onSelfUpdated?.();
            return reply({ok:true,...result,profile:self.effective()});
          }
          if(action==='review'){

            if(!controls.onSelfReview)throw Error('重选入口尚未接入');
            const result=await controls.onSelfReview();
            return reply({ok:true,...result,profile:self.effective()});
          }
          if(action==='autonomy-run'){
            if(!controls.autonomyTick)throw Error('自主任务尚未接入');

            const ran=await controls.autonomyTick({manual:true,target:Number(body.target)||0});
            return reply({ok:true,ran:ran===true,autonomy:controls.autonomy?.brief?.()||null});
          }
          if(action==='autonomy-pause'){controls.autonomy?.pause('panel');return reply({ok:true,autonomy:controls.autonomy?.brief?.()||null});}
          if(action==='autonomy-resume'){controls.autonomy?.resume();return reply({ok:true,autonomy:controls.autonomy?.brief?.()||null});}
          if(action==='outreach-run'){


            if(!controls.outreachTick)throw Error('主动消息尚未接入');
            const result=await controls.outreachTick({manual:true});
            return reply({ok:true,ran:!!result?.ran,stats:result?.stats||null,
              outreach:controls.outreach?.status?.()||null});
          }
          if(action==='outreach-toggle'){
            if(!controls.outreach?.setEnabled)throw Error('主动消息尚未接入');
            const enabled=controls.outreach.setEnabled(body.enabled===true);
            return reply({ok:true,enabled,outreach:controls.outreach.status()});
          }
          throw Error('未知操作');
        }
        if(url.pathname==='/api/persona') {
          if(!controls.onPersona)throw Error('人格编辑暂不可用');
          await controls.onPersona(body);return reply({ok:true});
        }
        if(url.pathname==='/api/provider') {
          if(!controls.onModelSettings)throw Error('模型设置暂不可用');
          const result=await controls.onModelSettings(body);
          return reply({ok:true,...result,
            message:result.backend==='agent2api'
              ?'已切到本机 Agent2API 网关；重启回复服务后生效。'
              :'模型提供商配置已保存；重启回复服务后生效。'});
        }
        if(url.pathname==='/api/agent2api') {
          if(!controls.onAgent2Api)throw Error('Agent2API 适配尚未接入');
          return reply(await controls.onAgent2Api({action:String(body.action||'status'),model:body.model,
            fresh:body.fresh===true,baseUrl:body.baseUrl,keyEnv:body.keyEnv}));
        }
        if(url.pathname==='/api/model-switch') {


          if(!controls.onModelSwitch)throw Error('模型切换暂不可用');
          const model=String(body.model||'').trim();
          if(!model)throw Error('请选择一个模型');
          const result=await controls.onModelSwitch({model,reasoningEffort:body.reasoningEffort,verify:body.verify!==false});
          store?.audit('global','local-panel','model_switched',{backend:result.backend,model:result.model});
          return reply({ok:true,...result,message:`已切到 ${model}；重启回复服务后生效。`});
        }
        if(url.pathname==='/api/image-generation') {
          if(!bot?.doubao?.summary)throw Error('图片服务尚未接入');
          if(body.action==='save') {
            const settings=bot.doubao.saveSettings(body);
            store?.audit('global','local-panel','image_provider_changed',{provider:settings.provider,enabled:settings.enabled});
            return reply({ok:true,settings,message:'生图设置已保存，下次请求立即生效；进行中的任务沿用原来源。'});
          }
          if(body.action==='cancel'){bot.doubao.chatgpt.cancel(body.jobId);return reply({ok:true,message:'已停止等待这个任务，网页聊天和已经生成的图片仍保留。'});}
          if(body.action==='resumeExisting'){
            const result=bot.doubao.chatgpt.resumeExisting(body.jobId);
            store?.audit('global','local-panel','image_existing_export_resumed',{jobId:body.jobId});
            return reply({...result,message:'将继续读取原来的图片聊天，不会再次提交提示词。'});
          }
          if(body.action==='test'){
            if(bot.doubao.provider!=='chatgpt')throw Error('请先选择 ChatGPT 生图来源');
            if(typeof body.prompt!=='string'||!body.prompt.trim()||body.prompt.length>3000||! /^(?:[a-f0-9-]{36})$/.test(body.requestId||''))throw Error('请填写测试提示词');
            const created=await bot.doubao.generate('local-panel',{prompt:body.prompt,ratio:'1:1',requestId:body.requestId});
            return reply({ok:true,jobId:created.job_id,message:'已提交一张 ChatGPT 测试图，会占用网页额度；结果只保存在本机，不发送到 QQ。'});
          }
          if(body.action==='sendToOwner'){
            const owner=String(bot.moderation?.settings().owners[0]||'');
            if(!/^\d{5,12}$/.test(owner))throw Error('请先配置主人QQ号');
            const job=bot.doubao.chatgpt.jobs[body.jobId];
            const testHash=createHash('sha256').update('local-panel').digest('hex').slice(0,16);
            if(!job||job.chatHash!==testHash||job.status!=='completed'||!bot.doubao.imagePath(job.images?.[0]))throw Error('请先等本机测试图保存完成');
            const target='private:'+owner,old=bot.doubao.deliveries[job.id];
            if(old&&old.chat!==target)throw Error('此图片已有其他交付目标');
            if(!old){
              bot.doubao.saveDelivery(job.id,{provider:'chatgpt',chat:target,user:owner,prompt:job.prompt,status:'ready',createdAt:Date.now(),
                event:{message_type:'private',group_id:target,user_id:Number(owner),message_id:'image-job:'+job.id}});
              store?.audit('global','local-panel','image_test_send_requested',{jobId:job.id,owner});
            }
            bot.watchDoubaoDelivery(job.id);
            return reply({ok:true,jobId:job.id,owner,deliveryStatus:bot.doubao.deliveries[job.id].status,message:'图片已加入主人私聊的交付队列；QQ离线时保留，恢复后补发。'});
          }
          if(!['Start','Stop','Restart','Status','Login','InstallExtension','Hibernate'].includes(body.action))throw Error('请选择明确的图片服务操作');
          if(body.action==='Status')return reply(bot.doubao.summary());
          if(body.action==='Hibernate')return reply({ok:true,...await bot.doubao.browserMemory.hibernate(),message:'空闲生图浏览器已释放；登录资料保留，下次生图自动启动。'});
          if(body.action==='Stop')bot.doubao.saveSettings({browserEnabled:false});
          else bot.doubao.saveSettings({browserEnabled:true});
          if(body.action==='Start'&&bot.doubao.provider==='chatgpt'){
            await bot.doubao.browserMemory.wakeReady();
            return reply({ok:true,...bot.doubao.summary(),message:'生图浏览器已唤醒；若网页提示登录，请打开 ChatGPT 登录。'});
          }
          const value=await (['Login','InstallExtension'].includes(body.action)?bot.doubao.manageChatGPTBrowser(body.action):bot.doubao.manageBrowser(body.action));

          const loginMessage=value?.reused?'图片浏览窗口已经开着，已切到现有的 ChatGPT 页面，没有另开标签。':'已打开网页登录，请使用与桌面端相同的账号。';
          return reply({ok:true,...value,message:body.action==='Login'?loginMessage:body.action==='InstallExtension'?'已打开扩展页与源码文件夹；请加载一次本机扩展，然后点击打开 ChatGPT 登录。':'浏览器操作已完成。'});
        }
        if(url.pathname==='/api/doubao') {
          if(!bot||!['Start','Stop','Restart','Status'].includes(body.action))throw Error('豆包操作不正确');
          if(body.action==='Status') {
            const value=await (bot.doubao.legacy||bot.doubao).tool('doubao_status',{});
            return reply({service:value.service,browserConnected:value.browser_connected,pageReady:value.doubao_page_ready,activeJob:value.active_job_id});
          }
          const result=await (bot.doubao.legacy||bot.doubao).manageBrowser(body.action);
          return reply({ok:true,running:result.running,enabled:result.enabled});
        }
      }
      if(url.pathname==='/api/bili-login') {
        const auth=controls.biliAuth||(controls.biliAuth=new BiliAuth(root));
        return reply(await auth.status());
      }
      if(url.pathname==='/api/qq-login')return reply(controls.qqLogin?await controls.qqLogin.status():{state:'unavailable',description:'QQ 登录管理尚未启动'});
      if(url.pathname==='/api/qq-login/qr') {
        if(!controls.qqLogin)throw Error('QQ 登录管理尚未启动');
        return send(200,'image/png',await controls.qqLogin.qrImage());
      }
      if(url.pathname==='/api/bili'){


        const db=store?.db;
        if(!db)return reply({available:false,reason:'STORAGE_UNAVAILABLE'});
        const bili=new BiliStore(db,{queue:controls.bot?.embeddingQueue||null});
        const stats=bili.stats();
        const profile=loadProfile(root,{interests:controls.selfState?.effective()});
        const activity=bili.activity({limit:12});
        const shares=bili.shares({status:'pending',limit:12});
        const query=String(url.searchParams.get('query')||'').trim().slice(0,120);
        const bvid=String(url.searchParams.get('bvid')||'').trim();
        if(bvid){
          if(!/^BV[0-9A-Za-z]{10}$/.test(bvid))return reply({available:true,stats,activity,shares,profile,error:'BV 号格式不正确'});
          const video=bili.getVideo(bvid);
          return reply({available:true,stats,activity,shares,profile,video,
            cards:video?bili.cards(bvid,{limit:30}).map(x=>({id:x.id,kind:x.kind,page:x.page,text:x.text,
              importance:x.importance,status:x.status,updatedAt:x.updated_at})).map(({updatedAt,...x})=>({...x,updatedAt})):[]});
        }
        if(query){


          const results=bili.search(query,{limit:15});
          try{bili.logActivity({kind:'search',source:'panel',query,ok:true,resultCount:results.length,detail:'本机知识库'});}catch{}
          return reply({available:true,stats,activity,shares,profile,query,
            results:results.map(x=>({bvid:x.bvid,title:x.video_title,owner:x.video_owner,
              page:x.page,kind:x.kind,text:x.text,importance:x.importance,match:x.match}))});
        }
        const videos=db.prepare(`SELECT bvid,title,owner,page_count,fetched_at,content_version,status
          FROM bili_videos ORDER BY fetched_at DESC LIMIT 20`).all();


        const history=bili.history({limit:12});
        return reply({available:true,stats,activity,shares,profile,videos,history,
          recall:controls.bot?.state?.lastBiliRecallAt
            ?{at:controls.bot.state.lastBiliRecallAt,count:controls.bot.state.lastBiliRecallCount||0,
              window:controls.bot.state.lastBiliRecallWindow||''}:null,
          watch:controls.biliWatch?controls.biliWatch.status():null,

          audio:controls.bot?.biliAudio?.status?.()||null});
      }
      if(url.pathname==='/api/outreach')return reply(controls.outreach?.status?.()||{available:false,reason:'OUTREACH_NOT_WIRED'});


      if(url.pathname==='/api/plans')return reply(controls.plans?.status?.()||{available:false,reason:'PLANS_NOT_WIRED'});
      if(url.pathname==='/api/vector-status'){


        const db=store?.db;
        if(!db)return reply({available:false,reason:'STORAGE_UNAVAILABLE'});
        const one=(sql,fallback=0)=>{try{return Number(db.prepare(sql).get()?.n ?? fallback);}catch{return fallback;}};
        const total=one('SELECT COUNT(*) n FROM embedding_vectors');
        const byKind=db.prepare('SELECT kind,COUNT(*) n FROM embedding_vectors GROUP BY kind').all().map(x=>({kind:x.kind,count:Number(x.n)}));
        const dims=db.prepare('SELECT dimensions,COUNT(*) n FROM embedding_vectors GROUP BY dimensions').all().map(x=>({dimensions:Number(x.dimensions),count:Number(x.n)}));
        const pending=one("SELECT COUNT(*) n FROM embedding_jobs WHERE status='pending'");
        const failed=one("SELECT COUNT(*) n FROM embedding_jobs WHERE status='failed'");
        const vecTable=!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='vec_items'").get();
        const cfgVector=(controls.bot?.cfg||controls.cfg)?.memory?.vector||{};
        let extensionPresent=false;
        try{extensionPresent=!!cfgVector.sqlitevec?.extensionPath&&fs.existsSync(cfgVector.sqlitevec.extensionPath);}catch{}
        const backend=cfgVector.backend==='sqlitevec'?'sqlitevec':'scan';


        const recommendation=total<5000?'stay':total<50000?'consider':'switch';


        const coverage=[];


        const pushCoverage=(kind,rowSql,rowArgs,vectorSql)=>{
          try{
            coverage.push({kind,rows:Number(db.prepare(rowSql).get(...(rowArgs||[]))?.n)||0,
              vectors:Number(db.prepare(vectorSql).get()?.n)||0});
          }catch(error){coverage.push({kind,rows:null,vectors:null,unavailable:String(error.message).slice(0,80)});}
        };

        pushCoverage('memory',"SELECT COUNT(*) n FROM learned_memories WHERE expires=0 OR expires>?",[Date.now()],
          "SELECT COUNT(*) n FROM embedding_vectors WHERE kind='memory'");
        pushCoverage('event',`SELECT COUNT(*) n FROM chat_events e
            WHERE e.role='user' AND length(trim(e.text))>=6
              AND e.text NOT LIKE '[图片]%' AND e.text NOT LIKE '[表情]%' AND e.text NOT LIKE '[语音]%'
              AND e.text NOT LIKE '[视频]%' AND e.text NOT LIKE '[文件]%' AND e.text NOT LIKE '[动画表情]%'`,[],
          "SELECT COUNT(*) n FROM embedding_vectors WHERE kind='event'");
        pushCoverage('bili',"SELECT COUNT(*) n FROM bili_cards WHERE status='active' AND kind IN ('summary','knowledge')",[],
          "SELECT COUNT(*) n FROM embedding_vectors WHERE kind='bili'");
        pushCoverage('sticker','SELECT COUNT(*) n FROM sticker_items',[],
          "SELECT COUNT(*) n FROM embedding_vectors WHERE kind='sticker'");
        const skipped=one("SELECT COUNT(*) n FROM embedding_jobs WHERE kind='event' AND status='skipped'");

        const sweep=controls.bot?.embeddingQueue?.stats?.().lastEventSweep||null;
        return reply({available:true,backend,extensionPresent,vecTable,vectors:{total,byKind,dimensions:dims},
          jobs:{pending,failed,skipped},coverage,coverageNote:
            'rows 是按与自动入队**完全相同的筛选条件**算出的"应当有向量"的源行数；vectors 是实际向量数。'
            +' event 的差集就是被判定为"不值得嵌入"的短口语（计入 skipped，是设计不是缺陷）；bili 只向量化 summary/knowledge 两类卡片。',
          autoUpdate:{intervalSeconds:Number((controls.bot?.cfg||controls.cfg)?.memory?.embedding?.intervalSeconds)||60,
            pending,failed,skipped,lastSweep:sweep,
            note:'每轮都会自动补上新增的记忆与消息；skipped 是"判过、不嵌入"，内容被改过会重新判断。'},
          recommendation,
          note:'P50/P95 与内存数据来自 tools/vec-bench.mjs 的离线合成向量测量，不代表线上负载。'});
      }
      if(url.pathname==='/api/image-generation')return reply(bot?.doubao?.summary?.()||{settings:{},chatgpt:{service:'offline'}});
      if(url.pathname==='/api/presence')return reply(await presenceOf(bot));
      if(url.pathname==='/api/vector-space') {


        const db=store?.db;
        if(!db)return reply({available:false,reason:'STORAGE_UNAVAILABLE'});
        const kindFilter=String(url.searchParams.get('kind')||'');
        const chatFilter=String(url.searchParams.get('chat')||'');
        let stamp='';
        try{stamp=String(db.prepare('SELECT COUNT(*) n,COALESCE(MAX(updated_at),0) m FROM embedding_vectors').get()?.m||'');}catch{}
        const count=Number((()=>{try{return db.prepare('SELECT COUNT(*) n FROM embedding_vectors').get()?.n||0;}catch{return 0;}})());
        const cacheKey=`${count}:${stamp}:${kindFilter}:${chatFilter}`;

        const freshRequested=url.searchParams.get('fresh')==='1';
        if(!freshRequested&&projectionCache.key===cacheKey)return reply({available:true,...projectionCache.value,cached:true});
        const where=[],params=[];
        if(kindFilter){where.push('kind=?');params.push(kindFilter);}
        if(chatFilter){where.push('chat=?');params.push(chatFilter);}
        let rows=[];
        try{
          rows=db.prepare(`SELECT kind,chat,subject_id,segment,dimensions,vector FROM embedding_vectors
            ${where.length?'WHERE '+where.join(' AND '):''} LIMIT 20000`).all(...params);
        }catch{return reply({available:false,reason:'VECTOR_READ_FAILED'});}


        const points=rows.map((row,index)=>({id:String(row.subject_id||('row'+index)),kind:row.kind,chat:row.chat,
          segment:Number(row.segment)||0,vector:decodeVector(row.vector)})).filter(point=>point.vector);
        const started=Date.now();
        const projected=projectTo3D(points);
        const byKind={};
        for(const point of projected.points)byKind[point.kind]=(byKind[point.kind]||0)+1;


        const edges=buildEdges(projected.points,{perNode:3,minSimilarity:0.45,limit:3000});


        const spatialEdges=buildSpatialEdges(projected.points,{perNode:2,limit:3000});
        const value={points:projected.points.map(({vector,...rest})=>({...rest,key:keyOf(rest)})),
          edges,spatialEdges,edgeCount:edges.length,spatialEdgeCount:spatialEdges.length,
          explained:projected.explained,
          retained:projected.retained,axisBalance:projected.axisBalance,dimensions:projected.dimensions,
          total:projected.total,byKind,centred:true,
          ...(projected.dropped?{dropped:projected.dropped,droppedNote:projected.droppedNote}:{}),
          ...(projected.note?{note:projected.note}:{}),
          filters:{kind:kindFilter,chat:chatFilter},
          computeMs:Date.now()-started};
        projectionCache={key:cacheKey,value};
        return reply({available:true,...value,cached:false});
      }
      if(url.pathname==='/api/vector-neighbours') {


        const db=store?.db;
        if(!db)return reply({available:false,reason:'STORAGE_UNAVAILABLE'});
        const targetKey=String(url.searchParams.get('key')||'');
        if(!targetKey)return reply({available:false,reason:'KEY_REQUIRED'});
        let rows=[];
        try{rows=db.prepare('SELECT kind,chat,subject_id,segment,vector FROM embedding_vectors LIMIT 20000').all();}
        catch{return reply({available:false,reason:'VECTOR_READ_FAILED'});}
        const points=rows.map((row,index)=>({id:String(row.subject_id||('row'+index)),kind:row.kind,chat:row.chat,
          segment:Number(row.segment)||0,vector:decodeVector(row.vector)})).filter(point=>point.vector);
        return reply({available:true,key:targetKey,neighbours:nearestNeighbours(points,targetKey,{limit:8})});
      }
      if(url.pathname==='/api/vector-detail') {


        const db=store?.db;
        if(!db)return reply({available:false,reason:'STORAGE_UNAVAILABLE'});
        const kind=String(url.searchParams.get('kind')||'');
        const pointId=String(url.searchParams.get('id')||'');
        const pointChat=String(url.searchParams.get('chat')||'');
        const segment=Number(url.searchParams.get('segment'))||0;
        if(!kind||!pointId)return reply({available:false,reason:'KIND_AND_ID_REQUIRED'});
        return reply(resolvePoint({db,root,assetRoot:assetLibraryRoot,point:{kind,chat:pointChat,id:pointId,segment}}));
      }
      if(url.pathname==='/api/vector-image') {

        const hit=imageFileFor({db:store?.db,root,assetRoot:assetLibraryRoot,
          api:String(url.searchParams.get('api')||''),key:String(url.searchParams.get('key')||'')});
        if(!hit)return send(404,'text/plain','Not found');
        return send(200,hit.type,fs.readFileSync(hit.file));
      }
      if(url.pathname==='/api/diagnostics')return reply(controls.diagnostics?.summary(Number(url.searchParams.get('hours'))||24)||{providers:[],note:'尚未接入本轮统计'});
      if(url.pathname==='/api/usage') {
        const usage=store?.usageSummary?.({chat});
        if(!usage)return reply({available:false,reason:'USAGE_STORAGE_UNAVAILABLE'});
        let performance=null;
        if(!chat){
          const groups=controls.diagnostics?.summary(24)?.providers||[];
          const count=groups.reduce((n,g)=>n+g.inputBytesSamples,0),known=groups.reduce((n,g)=>n+g.requests-g.unknownUsage,0);
          performance={hours:24,averageNewTextBytes:count?Math.round(groups.reduce((n,g)=>n+g.inputBytesTotal,0)/count):null,
            averageInputTokens:known?Math.round(groups.reduce((n,g)=>n+g.inputTokens,0)/known):null};
        }
        return reply({...usage,model:bot?.cfg.model||'',effort:bot?.cfg.reasoningEffort||'',performance,budget:controls.budget?.summary()||null});
      }
      if(url.pathname==='/api/account-limits')return reply(await controls.onUsageLimits?.()||{available:false,reason:'CODEX_NOT_CONNECTED'});
      if(url.pathname==='/api/overview')return reply({ready:bot?.ready,state:controls.status?.state,model:bot?.cfg.model,
        mood:(()=>{try{

          const chats=store?.db?store.db.prepare("SELECT key FROM local_settings WHERE scope='mood'").all().map(x=>x.key):[];
          return bot?.mood?.list?bot.mood.list(chats,Date.now()):[];
        }catch{return [];}})(),
        storage:store?.stats(),budget:controls.budget?.summary(),moderation:bot?.moderation.settings(),persona:bot?.cfg.persona,
        lastBackupAt:controls.status?.lastBackupAt,lastBackupError:controls.status?.lastBackupError,
        lastError:controls.status?.lastError,lastDecision:controls.status?.lastDecision,transport:controls.status?.transport,
        lastModelCheckAt:controls.status?.lastModelCheckAt,lastModelCheckError:controls.status?.lastModelCheckError,
        intake:controls.status?.intake||null,joinedGroups:controls.status?.joinedGroups||null,
        staleGroups:controls.status?.staleGroups||[],
        providerUnavailable:controls.status?.providerUnavailable,providerCooldownUntil:controls.status?.providerCooldownUntil});
      if(url.pathname==='/api/agent2api')return reply(await controls.onAgent2Api?.({action:'status'})||{ok:false,error:'NOT_WIRED'});
      if(url.pathname==='/api/provider') {
        let raw={};try{raw=JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8').replace(/^\uFEFF/,''));}catch{}
        const llm=raw.llm||{},keyEnv=String(llm.apiKeyEnv||'DFL_API_KEY');

        const backend=['openai_compatible','agent2api'].includes(llm.type)?llm.type:'codex';
        const keyConfigured=backend==='agent2api'?!!gatewayKey({settings:llm}).key:!!process.env[keyEnv];


        const runningBackend=String(controls.status?.backend||'');
        return reply({backend,
          codexModel:String(raw.model||''),reasoningEffort:String(raw.reasoningEffort||'high'),
          apiBase:String(llm.apiBase||''),model:String(llm.model||raw.model||''),apiKeyEnv:keyEnv,
          keyConfigured,supportsImages:llm.supportsImages!==false,
          maxTokens:Number(llm.maxTokens)||3000,maxTokensField:String(llm.maxTokensField||'max_tokens'),
          timeoutSeconds:Number(llm.timeoutSeconds)||90,savedRequiresRestart:!!controls.status?.modelSettingsPendingRestart,


          modelCatalog:routerCatalog(),
          running:{backend:runningBackend,

            model:String(controls.bot?.cfg?.model||''),
            effort:String(controls.bot?.cfg?.reasoningEffort||''),

            isApi:['agent2api','openai_compatible'].includes(String(controls.bot?.cfg?.llm?.type||'')),
            pendingRestart:!!controls.status?.modelSettingsPendingRestart}});
      }
      if(url.pathname==='/api/requests') {
        const owner=bot?.moderation.settings().owners[0];if(!owner)return reply({requests:[],needsOwner:true});
        const context=await bot.moderation.context({self_id:Number(bot.cfg.botQQ),user_id:Number(owner),message_type:'private',_private:true});
        return reply({requests:context.requests||[],pending:context.pending||null});
      }
      if(url.pathname==='/api/memory-library')return reply(store?.memoryLibrary({
        query:url.searchParams.get('q')||'',offset:url.searchParams.get('offset'),limit:url.searchParams.get('limit'),
        status:url.searchParams.get('status')||''
      })||{items:[],total:0,memoryTotal:0,summaryTotal:0,offset:0,limit:100,nextOffset:null});
      if(url.pathname==='/api/memory-search') {
        const query=String(url.searchParams.get('q')||'').slice(0,180),started=Date.now();
        const vector=query&&bot?.embedQuery?await bot.embedQuery(query):null;
        const scope=chat?[String(chat)]:null;
        return reply({query,vectorised:!!vector,vectorMs:Date.now()-started,
          coverage:bot?.memory?.coverage?.(scope)||null,
          facts:query&&bot?bot.memory.facts(query,{chat:chat?String(chat):undefined,limit:8,vector,includeWeak:true}):[],
          messages:query&&bot?bot.memory.searchLocal(query,String(chat||''),[],{vector}):[]});
      }
      if(url.pathname==='/api/memory-acceptance') {


        const hours=Math.max(0,Math.min(720,Number(url.searchParams.get('hours'))||0));
        const since=hours?Date.now()-hours*3600000:0;
        let report=null,warning=null;
        try{report=store?.memoryAcceptanceReport?.({since,growthDays:14})||null;}
        catch(error){warning=error?.message||'ACCEPTANCE_UNAVAILABLE';}
        const live=controls.status||{};
        return reply({generatedAt:new Date().toISOString(),windowHours:hours||null,warning,report,
          coverage:bot?.memory?.coverage?.(chat?[String(chat)]:null)||null,
          live:{at:live.lastMemoryExtractAt||null,chat:live.lastMemoryExtractChat||null,
            scanned:live.lastMemoryExtractScanned??null,count:live.lastMemoryExtractCount??null,
            stage:live.lastMemoryExtractStage||null,ms:live.lastMemoryExtractMs??null,
            error:live.lastMemoryExtractError??null,successAt:live.lastMemoryExtractSuccessAt||null},
          embedding:live.embedding||null});
      }
      if(url.pathname==='/api/media-library')return reply({stats:bot?.media?.stats?.(chat||'')||null,
        items:bot?.media?.library?.(chat||'',url.searchParams.get('q')||'',{user:url.searchParams.get('user')||'',
          limit:Number(url.searchParams.get('limit'))||60})||[]});
      if(url.pathname==='/api/social')return reply(bot?.society.snapshot(chat,'',bot?.contextFor(chat)||[],'')||{});
      if(url.pathname==='/api/memory-evidence') {
        if(!store||! /^(?:private:)?\d+$/.test(chat))throw Error('请选择有效的对话');
        return reply({candidates:store.feedbackCandidates(chat),revisions:store.memoryRevisions(chat)});
      }
      if(url.pathname==='/api/decisions')return reply(store?.decisions(chat)||[]);
      if(url.pathname==='/api/deliveries')return reply(store?.deliveryIntents(chat)||[]);
      if(url.pathname==='/api/speech-provider'){let cfg={};try{cfg=JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8').replace(/^\uFEFF/,''));}catch{}return reply({provider:cfg.voiceOutput?.provider||'qwen3-tts',active:bot?.cfg?.voiceOutput?.provider||'qwen3-tts'});}
      if(url.pathname==='/api/voices')return reply(coverVoiceSettings(bot?.cfg||{}));
      if(url.pathname==='/api/settings')return reply({chat,paused:store?.setting(chat,'paused')||false,social:store?.setting(chat,'social')||{},defaults:bot?.cfg.social||{},sharedSources:store?.setting(chat,'sharedSources')||[],globalPaused:store?.setting('global','paused')||false});
      if(url.pathname==='/api/qzone-daily')return reply({settings:bot?.qzoneDaily?.settings?.()||null,status:bot?.qzoneDaily?.status?.()||{status:'idle'}});
      if(url.pathname==='/api/stickers'){

        const lib=controls.stickers||bot?.stickers;
        if(!lib)return reply({available:false,reason:'STICKER_LIBRARY_UNAVAILABLE'});
        const rows=lib.rows().map(row=>({id:row.id,kind:row.kind,label:row.label,description:row.description,

          usage:row.usage||'unknown',animated:!!row.animated,frames:Number(row.frames)||0,uses:Number(row.uses)||0,
          lastUsedAt:Number(row.last_used_at)||0,at:Number(row.at)||0,
          known:!!String(row.description||'').trim()}));
        return reply({available:true,stats:lib.stats(),items:rows});
      }
      if(url.pathname==='/api/bili-inbox'){
        const inbox=bot?.biliInbox;
        if(!inbox)return reply({available:false,reason:'BILI_INBOX_UNAVAILABLE'});
        const realBudget=controls.bot?.biliInbox?.budget?.status?.()||null;
        const topBudget=controls.bot?.biliInteract?.budget?.status?.()||null;
        return reply({available:true,
          summary:inbox.summary(),

          budget:realBudget?{...realBudget,poolLabel:'回复池（评论回复 + 私信）'}:null,
          topLevel:topBudget?{usedToday:topBudget.topLevelToday,limit:topBudget.topLevelLimit}:null,
          recent:inbox.budget?.recent?.(12)||[],

          pendingUnknown:inbox.pendingUnknown?.({limit:20})||[],
          notifications:inbox.notifications({status:String(url.searchParams.get('status')||''),limit:30}),
          dmSessions:inbox.dmSessions({limit:20}),
          attention:controls.bot?.biliInbox?.needsAttention?.()||{count:0},
          owner:controls.bot?.biliOwner?{name:controls.bot.biliOwner.name,mid:controls.bot.biliOwner.mid||null,
            verified:!!controls.bot.biliOwner.verified,candidateMid:controls.bot.biliOwner.candidateMid||'',
            note:controls.bot.biliOwner.note||''}:null,
          shares:controls.bot?.biliShare?.list?.(10)||[],
          pendingShares:controls.bot?.biliShare?.pending?.()||[],
          session:controls.bot?.biliSession?.snapshot?.()||null});
      }
      if(url.pathname==='/api/studio'){


        const studio=controls.studio;
        if(!studio)return reply({available:false,reason:'STUDIO_UNAVAILABLE'});
        const sp=url.searchParams;
        const id=String(sp.get('id')||'').trim();
        if(id)return reply({available:true,...studio.detail(id)});
        return reply({available:true,...studio.overview({limit:Number(sp.get('limit'))||10}),


          capabilities:controls.studioCapabilities||null,


          worker:controls.studioWorker?.status?.()||null});
      }


      if(url.pathname==='/api/studio-craft'){
        const studio=controls.studio;
        if(!studio)return reply({available:false,reason:'STUDIO_UNAVAILABLE'});
        const sp=url.searchParams;
        const id=String(sp.get('id')||'').trim();
        if(!id)return reply({available:false,reason:'JOB_ID_REQUIRED'});
        const limit=Math.max(1,Math.min(500,Number(sp.get('limit'))||200));
        try{
          const events=studio.craftTrace(id,{limit})||[];
          return reply({available:true,jobId:id,
            steps:events.filter(e=>e.kind==='step').map(e=>({
              at:e.at,tool:e.data?.tool||'',ok:!!e.data?.ok,ms:e.data?.ms||0,
              model:e.data?.model||'',args:e.data?.args||null,
              summary:e.data?.summary||'',code:e.data?.code||'',error:e.data?.error||''})),
            scenes:events.filter(e=>e.kind==='scene-written').map(e=>({
              at:e.at,index:e.data?.index,total:e.data?.total,intent:e.data?.intent||''})),
            verdict:(events.filter(e=>e.kind==='verdict').slice(-1)[0]?.data)||null,
            crafted:(events.filter(e=>e.kind==='crafted').slice(-1)[0]?.data)||null,
            rendered:events.filter(e=>e.kind==='rendered').map(e=>({at:e.at,path:e.data?.path||'',final:!!e.data?.final})),
            fallback:events.filter(e=>e.kind==='craft-fallback').map(e=>({at:e.at,from:e.data?.from||'',reason:e.data?.reason||''})),
            total:events.length});
        }catch(error){
          return reply({available:false,reason:'CRAFT_TRACE_FAILED',
            detail:String(error?.message||error).slice(0,200)});
        }
      }
      if(url.pathname==='/api/video-memory'){


        const vm=controls.videoMemory;
        if(!vm)return reply({available:false,reason:'VIDEO_MEMORY_UNAVAILABLE'});
        const sp=url.searchParams;
        const noteId=String(sp.get('note')||'').trim();
        if(noteId){
          const note=vm.getNote(noteId);
          if(!note)return reply({available:true,note:null});
          const posts=controls.qzonePublisher?.references?.({kind:'video_note',id:note.id})||[];
          const session=note.sessionId?vm.session(note.sessionId):null;
          return reply({available:true,note,history:vm.noteHistory(note.id),posts,
            session:session?{id:session.id,bvid:session.bvid,title:session.title,watchedAt:session.watchedAt,
              depth:session.depth,url:session.url}:null});
        }
        const days=Math.max(1,Math.min(365,Number(sp.get('days'))||14));
        const limit=Math.max(1,Math.min(50,Number(sp.get('limit'))||10));
        const offset=Math.max(0,Number(sp.get('offset'))||0);
        const digest=vm.videoDigest({bvid:String(sp.get('bvid')||''),q:String(sp.get('q')||''),
          kind:String(sp.get('kind')||''),from:Date.parse(sp.get('from')||'')||0,
          to:Date.parse(sp.get('to')||'')||0,limit,offset});
        const postsOf=id=>controls.qzonePublisher?.references?.({kind:'video_note',id})||[];
        return reply({available:true,days,stats:vm.stats(),total:digest.total,
          rows:digest.rows.map(row=>({...row,
            notes:row.notes.map(note=>({...note,posts:postsOf(note.id)})),
            sessionPosts:controls.qzonePublisher?.references?.({kind:'video_session',id:row.session.id})||[]}))});
      }
      if(url.pathname==='/api/bili-audio'){


        const audio=controls.bot?.biliAudio||bot?.biliAudio;
        const key=String(url.searchParams.get('key')||'').trim();
        if(!audio)return send(503,'text/plain','Audio offline');
        if(!/^[0-9a-f]{16}$/.test(key))return send(400,'text/plain','Bad key');
        const file=audio.segmentFile?.(key);
        if(!file||!fs.existsSync(file))return send(404,'text/plain','Not found');
        const ext=path.extname(file).slice(1).toLowerCase();
        const type={mp3:'audio/mpeg',wav:'audio/wav'}[ext];
        if(!type)return send(415,'text/plain','Unsupported');
        return send(200,type,fs.readFileSync(file));
      }
      if(url.pathname==='/api/qzone-asset'){


        const pub=controls.qzonePublisher||bot?.qzonePublisher;
        const postId=String(url.searchParams.get('post')||'').trim();
        const position=Number(url.searchParams.get('pos'));
        if(!pub||!postId||!Number.isInteger(position))return send(400,'text/plain','Bad request');
        const asset=pub.assets(postId).find(item=>item.position===position);
        if(!asset||!fs.existsSync(asset.path))return send(404,'text/plain','Not found');
        const ext=path.extname(asset.path).slice(1).toLowerCase();
        const type={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif'}[ext];
        if(!type)return send(415,'text/plain','Unsupported');
        return send(200,type,fs.readFileSync(asset.path));
      }
      if(url.pathname==='/api/qzone-posts'){

        const pub=controls.qzonePublisher||bot?.qzonePublisher;
        if(!pub)return reply({available:false,reason:'QZONE_NOT_READY'});
        const sp=url.searchParams;
        const postId=String(sp.get('postId')||'').trim();
        if(postId){
          const post=pub.post(postId);
          if(!post)return reply({available:true,post:null});
          const vm=controls.videoMemory;
          const refs=post.refs.map(ref=>{
            const base={...ref};
            if(ref.kind==='video_note'&&vm){const note=vm.getNote(ref.id);base.noteDetail=note?{id:note.id,kind:note.kind,kindLabel:note.kindLabel,text:note.text,status:note.status}:null;}
            if(ref.kind==='video_session'&&vm){const session=vm.session(ref.id);base.sessionDetail=session?{id:session.id,bvid:session.bvid,title:session.title,watchedAt:session.watchedAt}:null;}
            return base;
          });
          return reply({available:true,post:{...post,refsDetail:refs}});
        }
        const limit=Math.max(1,Math.min(50,Number(sp.get('limit'))||12));
        const offset=Math.max(0,Number(sp.get('offset'))||0);
        return reply({available:true,stats:pub.stats(),posts:pub.posts({limit,offset,status:String(sp.get('status')||'')})});
      }
      if (url.pathname === '/api/sessions') {
        const chats = new Set([...Object.keys(sessions.state.sessions), ...Object.keys(wake?.state.chats || {})]);
        const list = [...chats].map(chat => { const entry = sessions.state.sessions[chat] || {}; const state = wake?.state.chats[chat];
          return { chat, threadId: entry.threadId, protocol:entry.protocol,compactions:entry.compactions||0,lastCompactedAt:entry.lastCompactedAt||'',
          lastSubmittedBytes:entry.lastSubmittedBytes,lastToolCalls:entry.lastToolCalls,
          wake: state ? { mode: state.until <= Date.now() ? 'diving' : state.mode, until: state.until, silentStreak: state.silentStreak,
            hourlyWakes: state.calls.filter(t => Date.now() - t < 3600000).length, lastReason: state.lastReason } : null,
          model: entry.model, turns: entry.turns || 0, lastUsedAt: entry.lastUsedAt || '', lastCachePercent: entry.lastCachePercent,
          lastModelMs: entry.lastModelMs, lastUsage: entry.lastUsage, totalInputTokens: entry.totalInputTokens, totalCachedTokens: entry.totalCachedTokens }; });
        return send(200, 'application/json; charset=utf-8', JSON.stringify(list.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))));
      }
      if (url.pathname === '/api/messages') {
        const chat = url.searchParams.get('chat');
        const records = (memory.recent?memory.recent(chat,150,0):memory.records.filter(x => x.chat === chat).slice(-150)).map(({ at, role, speaker, text }) => ({ at, role, speaker, text }));
        return send(200, 'application/json; charset=utf-8', JSON.stringify(records));
      }
      return send(404, 'text/plain', 'Not found');
    }
    const assets = { '/': ['viewer.html', 'text/html; charset=utf-8'], '/viewer.js': ['viewer.js', 'text/javascript; charset=utf-8'],
      '/viewer.css': ['viewer.css', 'text/css; charset=utf-8'], '/qq-login':['qq-login.html','text/html; charset=utf-8'],
      '/bili-page.js':['bili-page.js','text/javascript; charset=utf-8'],
      '/qzone-page.js':['qzone-page.js','text/javascript; charset=utf-8'],

      '/vector-page.js':['vector-page.js','text/javascript; charset=utf-8'],

      '/vector-frame.mjs':['vector-frame.mjs','text/javascript; charset=utf-8'],
      '/bili-login':['bili-login.html','text/html; charset=utf-8'],
      '/bili-login.js':['bili-login.js','text/javascript; charset=utf-8'], '/bili-login.css':['bili-login.css','text/css; charset=utf-8'],
      '/qq-login.js':['qq-login.js','text/javascript; charset=utf-8'], '/qq-login.css':['qq-login.css','text/css; charset=utf-8'],

      '/craft':['craft.html','text/html; charset=utf-8'] };
    const asset = assets[url.pathname];
    if (!asset) return send(404, 'text/plain', 'Not found');
    send(200, asset[1], fs.readFileSync(path.join(root, asset[0])));
    }catch(error){if(!res.headersSent)send(400,'application/json; charset=utf-8',JSON.stringify({error:String(error.message).slice(0,200)}));else res.end();}
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return server;
}
