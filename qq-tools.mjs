import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {QQExtensions} from './qq-extensions.mjs';
import {CrossChat} from './cross-chat.mjs';
import {BiliStore} from './bili-store.mjs';
import {RetrievalTrace} from './retrieval-trace.mjs';
import {authorize, capabilityOf} from './capabilities.mjs';
import {assess, buildOutgoing, OUTREACH_MAX_CHARS} from './outreach.mjs';
import {assessIntent, needsPower, nextBeijingTime, selfTiming} from './plans.mjs';
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;


export function biliClientFor(bot){
  const raw=bot?.biliWatch?.client??bot?.biliClient??null;
  const client=typeof raw==='function'?raw():raw;
  if(!client)throw Error('BILI_CLIENT_UNAVAILABLE');
  return client;
}


export async function fetchOwnerVideos({client, owner, limit=10}={}){
  if(!owner?.verified||!/^\d{3,}$/.test(String(owner.mid||''))){
    throw Error('BILI_OWNER_NOT_VERIFIED: 主人账号还没核实过，不能确定是哪一个，先别去查');
  }
  const out={owner:{name:owner.name,mid:owner.mid,verified:true},queriedAt:new Date().toISOString()};

  out.profile=await client.profile({mid:owner.mid}).catch(e=>({unavailable:true,
    reason:String(e?.message||e).slice(0,80)}));
  out.relation=await client.relationStat({mid:owner.mid}).catch(()=>null);
  const n=Math.max(1,Math.min(20,Number(limit)||10));
  try{
    out.videos=await client.spaceVideos({mid:owner.mid,limit:n});
  }catch(error){


    out.videos={items:[],complete:false,degraded:true,reason:String(error?.message||error).slice(0,80),
      note:'这次没能取到投稿列表（平台返回 '+String(error?.message||error).slice(0,40)+'）。'
        +'这不代表主人没有投稿；也别拿搜索到的同名结果顶替。'};
  }
  return {...out,
    notice:out.videos?.degraded
      ?'这次没查到投稿，照实说没查到就行，不要说"我看了"，也不要答应以后再去看。'
      :'这是主人真实的公开投稿列表（按发布时间）。你可以表达自己的判断，但不用为了礼貌去点赞、评论或分享。'};
}


const RECALL_WINDOW_MS = 3 * 60 * 1000;


function selfSentMessages(bot, chat) {
  const records = (() => {
    try { return bot.memory?.recent?.(chat, 40, 0) || []; } catch { return []; }
  })();
  return records
    .filter(row => row?.role === 'assistant')
    .map(row => {

      const parts = String(row.id || '').split(':');
      const messageId = parts.length >= 3 ? parts[parts.length - 2] : '';
      return { messageId, at: Number(row.at) || 0, text: String(row.text || '').slice(0, 120) };
    })
    .filter(row => /^\d+$/.test(row.messageId))
    .sort((a, b) => b.at - a.at);
}


function forgetSentMessage(bot, chat, messageId) {
  const store = bot.memory?.store;
  if (!store?.db || !chat) return;
  try {
    store.db.prepare('DELETE FROM chat_events WHERE chat=? AND id=?').run(String(chat), `${chat}:${messageId}:assistant`);
  } catch {                       }
  try { bot.group(chat)?.sentIds?.delete(String(messageId)); } catch {          }
}


export function createQQToolDispatcher(bot) {
 const extensions=bot.extensions||new QQExtensions(bot);bot.extensions=extensions;
 const crossChat=new CrossChat(bot,extensions);
 const ownerOf=()=>String(bot.moderation?.settings?.().owners?.[0]||'');


 const trace=()=>{
   const db=bot.memory?.store?.db;
   if(!db)return null;
   bot.retrievalTrace??=new RetrievalTrace(db);
   return bot.retrievalTrace;
 };
 const execute=async(name,args,context,call)=>{
  const host=context._host,task=context._autonomy,autonomous=!!task?.verified;


  const chat=autonomous?'autonomous':String(call.chat);
  if(autonomous){


    if(!bot.ready&&name!=='bili_inbox')throw Error('QQ_CONTEXT_EXPIRED');
    if(!bot.ready&&(!bot.autonomy||typeof bot.autonomy.current!=='function'||
      !Number.isFinite(Number(task.expiresAt))||Number(task.expiresAt)<=0))throw Error('AUTONOMY_EXPIRED');


    if(bot.autonomy){
      if(typeof bot.autonomy.byId==='function'){
        if(!bot.autonomy.byId(task.id))throw Error('AUTONOMY_EXPIRED');
      }else if(bot.autonomy.current()?.id!==task.id)throw Error('AUTONOMY_EXPIRED');
    }
    if(task.expiresAt&&Number(task.expiresAt)<Date.now())throw Error('AUTONOMY_EXPIRED');
  }else{
    const g=bot.group(chat);
    if(!host||!host.event||host.chat!==chat||!bot.ready||host.epoch!==bot.connectionEpoch||
      host.contextEpoch!==(g.contextEpoch||0)||bot.paused(chat))throw Error('QQ_CONTEXT_EXPIRED');
  }
  const event=host?.event||null;
  const gate=authorize({tool:name,args,context,event,owner:ownerOf(),autonomy:task});


  const publishExplained = name === 'video_studio' && !gate.ok && gate.capability === 'video.publish';
  if(!gate.ok && !publishExplained)throw Error(gate.code);


  const direct=context.mode==='direct'||autonomous;
  if(name==='qq_crosschat')return crossChat.call(args,context,call);
  if(name==='video_studio') {


    const studio=bot.studio;
    if(!studio)throw Error('STUDIO_UNAVAILABLE');
    const op=String(args.operation||'status');
    if(op==='propose'){
      const out=studio.create({idea:args.idea, ownerChat:chat, meta:{
        materials:args.materials||null, durationSec:Number(args.durationSec)||0,
        proposedTitle:String(args.title||''), proposedBy:String(args.proposedBy||'self')
      }});
      if(!out.ok)throw Error(out.code);

      return {data:{job:out.job,
        notice:'提案已经交给主人了，现在还没开工。主人明确同意之后才会开始；在那之前不要承诺任何交付时间。'}};
    }
    if(op==='list'||op==='status'){
      const limit=Math.max(1,Math.min(20,Number(args.limit)||5));
      const one=args.jobId?studio.detail(String(args.jobId)):null;
      if(one&&one.ok)return {data:{job:one.job,assets:one.assets.length,
        runs:one.runs.length,
        notice:'这是账本里的真实进度，不要凭记忆说做完了没有。'}};
      return {data:{jobs:studio.list({limit}),
        notice:'状态是账本里的真实值；paused=true 表示被暂停了，不会自己往下走。'}};
    }
    if(op==='cancel'){
      const out=studio.cancel(String(args.jobId||''),{by:'self',reason:String(args.reason||'').slice(0,200)});
      if(!out.ok)throw Error(out.code);
      return {data:{job:out.job,notice:'已放弃这一条。'}};
    }


    if(op==='reopen'){
      const id=String(args.jobId||'');
      if(!id)throw Error('STUDIO_JOB_ID_REQUIRED');
      const before=studio.detail(id);
      const out=studio.reopen(id,{by:'self',reason:String(args.reason||'').slice(0,200)});
      if(!out.ok)throw Error(out.code);
      return {data:{job:out.job,reopenCount:out.count,
        notice:`已经把这条拉回待审，你的判断轮数重新开始（这是第 ${out.count} 次重开）。`
          +`${before?.job?.reviewNotes?.length?`你之前的 ${before.job.reviewNotes.length} 条审阅记录还在，`+
            `改稿时会照着你最后一次的意见来。`:''}`
          +'重开本身要花一轮模型的力气，觉得没必要就别重开。'}};
    }


    if(op==='publish'||op==='start'||op==='produce') {
      return {data:{refused:true,reason:'video.publish',
        notice:'开工和投稿都不在聊天里做：开工要主人批准提案，投稿要主人看过成片并明确说"发"。' +
          '你现在能做的只有起念、看进度、放弃。'}};
    }
    throw Error('VIDEO_OPERATION_UNKNOWN');
  }
  if(['qq_reaction','qq_favorites','qq_qzone','qq_account','qq_voice'].includes(name))return extensions.call(name,args,context,call);
  switch(name) {
   case 'qq_memory':{
    if(!bot.memory.enabled)throw Error('MEMORY_DISABLED');


    if(args.chat) {
      const read=await bot.readChatLatest(String(args.chat).slice(0,32),chat,event,Math.max(1,Math.min(20,Number(args.span)||8)));
      return {data:read};
    }
    if(args.open) {
      const opened=await bot.openMemoryRef(String(args.open).slice(0,32),chat,event,Number(args.span)||4);
      return {data:{opened,notice:'opened.where只说明来源类型，不含群号群名；messages按时间排列，ref可继续向相邻消息回跳。'}};
    }
    if(args.history) {

      const started=Date.now();
      const key=String(args.history).trim().slice(0,160);
      if(!key)throw Error('MEMORY_HISTORY_EMPTY');
      const history=bot.memory.store?.memoryHistory(chat,key)||[];
      trace()?.record({tool:'qq_memory',strategy:'history:'+key.slice(0,20),
        candidates:history.length,filtered:0,hit:history.length>0,
        durationMs:Date.now()-started,evidence:[],reason:history.length?'versions':'no_history'});
      return {data:{history,diagnostic:{candidates:history.length,
        emptyReason:history.length?'':'没有这个主题的记忆历史（可能没记过、已删除或 key 不对）',
        nextSteps:history.length?[]:['换记忆主题 key 或关键词','用 query 先找到记忆再查 history']},
        notice:'history 是按时间排列的同一事实的版本：validUntil=0 的是当前值，其余是历史版本。回答"以前喜欢什么/现在喜欢什么/什么时候改的"时据此说，不要把历史版本当成现在仍成立。'}};
    }
    if(args.person) {
      const started=Date.now();
      const person=await bot.personMemory(String(args.person).slice(0,40),String(args.query||'').slice(0,180),chat,event);
      const statements=(person?.statements||[]);
      const located=person?.status==='ok';
      const ambiguous=person?.status==='ambiguous';
      trace()?.record({tool:'qq_memory',strategy:'person:'+String(args.person).slice(0,12),
        candidates:statements.length,filtered:0,hit:located&&statements.length>0,
        durationMs:Date.now()-started,evidence:statements.map(x=>x.ref).filter(Boolean),
        reason:!located?String(person?.status||'not_found'):(person?.expanded?'expanded_synonyms':'match')});
      return {data:{person,
        diagnostic:{
          located,ambiguous,
          person:person?.person?.name||'',
          aliases:person?.person?.aliases||[],
          candidates:statements.length,
          expanded:!!person?.expanded,
          emptyReason:located&&!statements.length?'该人没有匹配这条查询的发言（可换 person 名或放宽 query）':'',
          nextSteps:located&&!statements.length?['用 open 回查该人的其他发言','换关键词或同义表达','确认是否在可访问的对话范围内']:[]
        },
        notice:'person 只检索该发言人自己说过的话，不含他人的转述或评价。diagnostic.located 表示人物是否定位成功，ambiguous 表示多人同昵称未强行归属。'}};
    }
    const query=String(args.query||'').trim().slice(0,180);
    if(!query)throw Error('MEMORY_QUERY_EMPTY');
    const started=Date.now();


    const vector=await bot.embedQuery?.(query);
    const local=(bot.memory.searchLocal(query,chat,[],{vector})||[]).map(x=>({where:'本对话',speaker:x.speaker||'',
      role:x.role,text:x.text,at:x.at,ref:x.ref||'',...(x.match?{match:x.match}:{}),
      ...(typeof x.similarity==='number'?{similarity:Number(x.similarity.toFixed(3))}:{})}));
    const rawFacts=(bot.memory.facts?bot.memory.facts(query,{chat,limit:6,vector,includeWeak:true}):
      bot.memory.store?.memories(chat,query,6,{includeWeak:true})||[]);

    try { bot.memory.store?.recordMemoryUse?.(rawFacts.map(x=>x.id).filter(Boolean)); } catch {}
    const learned=rawFacts.map(x=>({kind:x.kind,text:x.text,
      key:x.memory_key||x.key||'',
      importance:Math.round(Number(x.importance)*100),...(x.status?{status:x.status}:{}),
      ...(x.match?{match:x.match}:{}),
      ...(typeof x.similarity==='number'?{similarity:Number(x.similarity.toFixed(3))}:{}),
      ref:bot.memory.refOf?bot.memory.refOf(chat,x):''}));
    const other=args.scope==='authorized'&&event&&!event._mixedBatch?await bot.authorizedMemorySearch(query,chat,event):[];
    const total=local.length+learned.length+other.length;
    const strategy=vector?.length?(local.some(x=>x.match)||learned.some(x=>x.match)?'fts+vector':'keyword'):'keyword';


    const scope=bot.memoryScope?bot.memoryScope(chat,event):null;
    const wantsVideo=/(?:视频|B站|bilibili|哔哩|BV|那个视频|讲过什么|看了什么|刷了)/i.test(query);
    const wantsPerson=/(?:说过|讲过|提过|聊过|评价|吐槽|是谁|这个人|那个人)/.test(query);
    const related=(wantsVideo||wantsPerson)&&bot.memory.oneHopExpand?bot.memory.oneHopExpand({
      chat, chats:scope?.all?null:scope?.chats, scope:scope?.all?null:scope?.chats,
      person:'', bvid:'', limit:4}) : null;
    trace()?.record({tool:'qq_memory',strategy, candidates:total, filtered:0, hit:total>0,
      durationMs:Date.now()-started,
      evidence:[...local,...learned,...other].map(x=>x.ref).filter(Boolean).slice(0,12),
      reason:total?'hits':'no_match'});
    return {data:{local,learned,other,related,
      diagnostic:{candidates:total,strategy,vectorUsed:!!vector?.length,
        emptyReason:total?'':'这个关键词没命中；可换 person 查具体某人，或用同义表达重查。',
        nextSteps:total?[]:['改用 person 参数定位人物','换关键词/同义表达','用 scope=authorized 扩大授权范围（仅主人可跨对话）']},
      notice:'仅为本机真实保留且当前发言人获准访问的资料。where只区分本对话、其他群、其他私聊；片段不足时用ref回跳原文。related 是一跳关联结果：people 是该人物的候选与发言，participants 是某条消息在场的其他人，bvids 是本对话提到过的 B 站 BV 号（外部资料，不代表群友个人事实，也绝不据此推断人与人关系好坏）。'}};
   }
   case 'bili_knowledge':{
    const db=bot.memory?.store?.db;
    if(!db)throw Error('STORAGE_UNAVAILABLE');
    const bili=bot.biliStore||(bot.biliStore=new BiliStore(db,{queue:bot.embeddingQueue}));
    const bvid=String(args.bvid||'').trim();
    if(bvid){
      if(!/^BV[0-9A-Za-z]{10}$/.test(bvid))throw Error('BILI_BVID_INVALID');
      const started=Date.now();
      const video=bili.getVideo(bvid);
      if(!video||video.status!=='active'){
        trace()?.record({tool:'bili_knowledge',strategy:'bvid',candidates:0,filtered:0,hit:false,durationMs:Date.now()-started,reason:'deleted_or_missing'});
        return {data:{video:null,cards:[],diagnostic:{candidates:0,emptyReason:'这个视频没有本机知识卡（可能未抓取或已删除）'},notice:'本机没有这个视频的知识卡。'}};
      }
      const cards=bili.cards(bvid,{limit:20}).map(x=>({kind:x.kind,page:x.page,text:x.text,importance:Math.round(Number(x.importance)*100)}));
      trace()?.record({tool:'bili_knowledge',strategy:'bvid',candidates:cards.length,filtered:0,hit:cards.length>0,durationMs:Date.now()-started,evidence:[bvid],reason:cards.length?'hits':'no_cards'});
      return {data:{video:{bvid:video.bvid,title:video.title,owner:video.owner,duration:video.duration,pubdate:video.pubdate,source_url:video.source_url,pages:video.pages.length},
        cards,diagnostic:{candidates:cards.length},
        notice:'B站外部资料，不是群友的说法；引用时要说明来自哪个视频。'}};
    }
    const query=String(args.query||'').trim().slice(0,180);
    if(!query)throw Error('BILI_QUERY_EMPTY');
    const started=Date.now();
    const limit=Math.max(1,Math.min(10,Number(args.limit)||5));
    const keyword=bili.search(query,{limit:limit*2});
    const vector=await bot.embedQuery?.(query);
    const rows=vector?.length?bili.searchSemantic(vector,{index:bot.memory?.index,keywordRows:keyword,limit}):keyword.slice(0,limit);


    try{bili.logActivity({kind:'search',source:'tool',chat:String(args.chat||''),query,ok:true,resultCount:rows.length,detail:'qq_memory 工具'});}catch{}
    const results=rows.map(x=>({bvid:x.bvid,title:x.video_title,page:x.page,kind:x.kind,
      text:String(x.text).slice(0,300),source:x.match||'fts',
      ...(typeof x.similarity==='number'?{similarity:Number(x.similarity.toFixed(3))}:{})}));
    trace()?.record({tool:'bili_knowledge',strategy:vector?.length?'fts+vector':'fts',candidates:results.length,filtered:0,hit:results.length>0,durationMs:Date.now()-started,evidence:results.map(x=>x.bvid).slice(0,12),reason:results.length?'hits':'no_match'});
    return {data:{results,diagnostic:{candidates:results.length,vectorUsed:!!vector?.length,
      emptyReason:results.length?'':'知识库里没有匹配这个描述的视频；可换关键词或给 BV 号。',
      nextSteps:results.length?[]:['换更具体的关键词','提供 BV 号直接查']},
      notice:'来自本机 B 站知识库的外部资料，不是群友的个人事实；没有结果就直说没查到。'}};
   }
   case 'bili_history':{


    const bili=bot.biliStore||(bot.memory?.store?.db
      ? new BiliStore(bot.memory.store.db,{queue:bot.embeddingQueue}) : null);
    if(!bili)throw Error('BILI_STORE_UNAVAILABLE');
    const hours=Number(args.hours),days=Number(args.days);
    const span=days>0?days*86400000:(hours>0?hours*3600000:86400000);
    const {total,hasMore,rows}=bili.history({since:Date.now()-span,
      kind:String(args.kind||'').trim(),query:String(args.query||'').trim().slice(0,60),
      bvid:String(args.bvid||'').trim(),ok:args.failed===true?false:null,
      limit:Math.max(1,Math.min(20,Number(args.limit)||10)),offset:Number(args.offset)||0});


    const visible=rows.filter(row=>row.videoStatus!=='deleted');
    trace()?.record({tool:'bili_history',strategy:'time',candidates:visible.length,filtered:rows.length-visible.length,hit:visible.length>0,durationMs:0,evidence:visible.map(x=>x.bvid).slice(0,12),reason:visible.length?'hits':(total?'all_filtered':'no_activity')});
    return {data:{total,hasMore,count:visible.length,rows:visible,
      diagnostic:{candidates:visible.length,filtered:rows.length-visible.length,emptyReason:visible.length?'':(total?'这个时间范围内只有已删除的活动':'这个时间范围内没有 B 站活动记录')},
      notice:'宿主记录的 B 站活动，不是群友说过的话。depth 是真实深度：search 只是搜到，metadata 只有标题标签，subtitles 读过字幕，cards 才写成知识卡，shared 只是排队，sent 才是真的发出。没有对应深度的行为不要描述成发生过。'}};
   }
   case 'bili_profile':{

    if(!bot.biliRequests)throw Error('BILI_REQUESTS_UNAVAILABLE');
    const mid=String(args.mid||'').trim();
    const name=String(args.name||'').trim();
    const client=biliClientFor(bot);
    if(String(args.operation||'profile')==='my_applications'){
      const requesterId=String(event?.user_id||'').trim();
      return {data:{requests:bot.biliRequests.requests({requesterId,limit:5}),
        notice:'approved 只是同意；watched 才是真的看过。'}};
    }


    if(String(args.operation||'')==='owner_videos'){


      return {data:await fetchOwnerVideos({client, owner:bot.biliOwner,
        limit:Number(args.limit)||10})};
    }
    let target=mid, resolvedBy=null;
    if(!target&&name){

      const found=await client.searchByAuthor({name,limit:5}).catch(()=>null);
      const hit=found?.items?.[0];
      if(!hit)throw Error('BILI_USER_NOT_FOUND');
      target=String(hit.mid||'');
      resolvedBy={name,mid:target,how:'search',complete:false,
        note:'按名字搜到的是搜索结果里的第一个，可能不是你要找的那个人；有 mid 时优先用 mid。'};
    }
    if(!target)throw Error('BILI_PROFILE_TARGET_REQUIRED');
    const out={resolvedBy};
    out.profile=await client.profile({mid:target});
    out.relation=await client.relationStat({mid:target}).catch(()=>null);
    try{ out.videos=await client.spaceVideos({mid:target,limit:Math.max(1,Math.min(20,Number(args.limit)||10))}); }
    catch(error){

      out.videos={items:[],complete:false,degraded:true,
        note:'投稿列表这次取不到（'+String(error?.message||error).slice(0,60)+'）；这不代表他没有投稿。'};
    }
    return {data:{...out,
      notice:'公开资料 + 投稿 + 关注/粉丝数。互动记录（谁评论过、谁私信过）要用收件箱看，不在这里。'}};
   }
   case 'bili_request':{


    if(!bot.biliRequests)throw Error('BILI_REQUESTS_UNAVAILABLE');
    const op=String(args.operation||'');
    if(op==='request'){
      const requesterId=String(event?.user_id||context._autonomy?.delegator||'').trim();
      if(!requesterId)throw Error('BILI_REQUESTER_REQUIRED');
      const created=bot.biliRequests.request({
        requesterKind:event?.message_type==='private'?'private':(autonomous?'self':'group'),
        requesterId,
        requesterName:String(event?.sender?.card||event?.sender?.nickname||'').slice(0,60),
        channel:chat,
        bvid:String(args.bvid||''),
        title:String(args.title||''),
        want:String(args.want||'watch'),
        reason:String(args.reason||'').slice(0,200),
        sourceMessageId:String(event?.message_id||''),
      });
      const auto=created.status==='approved';
      return {data:{...created,
        notice:auto
          ?'在名单里，已经同意。真正去看还要执行器跑一趟，看完才会有结果，现在别说已经看过了。'
          :'申请已经记下并转给主人了。主人同意之后才会去看；在那之前不要答应具体时间，也不要说已经看了。'}};
    }
    if(op==='status'){
      const mine=bot.biliRequests.requests({requesterId:String(event?.user_id||''),limit:5});
      return {data:{requests:mine,...bot.biliRequests.status(),
        notice:'status=approved 只是同意；watched 才是真的看过。reply_state=none 表示还没答复。'}};
    }
    if(op==='approve'||op==='reject'){

      const owner=String(bot.moderation?.settings?.().owners?.[0]||'');
      if(!owner||String(event?.user_id||'')!==owner||event?.message_type!=='private')
        throw Error('OWNER_PRIVATE_REQUIRED');
      return {data:bot.biliRequests.decide(String(args.id||''),op==='approve',{by:'owner',
        note:String(args.note||'')})};
    }
    throw Error('BILI_REQUEST_OPERATION_INVALID');
   }
   case 'qzone_comments':{


    if(!bot.qzoneComments)throw Error('QZONE_COMMENTS_UNAVAILABLE');
    const comments=bot.qzoneComments;
    const op=String(args.operation||'status');
    if(op==='status')return {data:{...comments.status(),
      notice:'autoReply=false 表示只读不写：能读、能排，但不会真发出去。'
        +'writeParamsVerified=false 表示写入参数还没验证，即使打开开关也不会发。'}};
    if(op==='list'){
      const tid=String(args.tid||'');
      return {data:{comments:comments.comments({tid,limit:Math.max(1,Math.min(50,Number(args.limit)||20))}),
        replies:comments.replies({state:String(args.state||''),limit:20}),
        notice:'replies 里 state=pending 是"想好了还没发"（开关关着或额度用完）；'
          +'skipped 是她主动决定不回；uncertain 是结果未知，要先核实，不要重发。'}};
    }
    if(op==='sync'){

      return {data:await comments.sync({num:Math.max(1,Math.min(10,Number(args.num)||5)),
        replynum:Math.max(1,Math.min(50,Number(args.replynum)||10))})};
    }
    if(op==='reconcile')return {data:await comments.reconcile({})};
    throw Error('QZONE_COMMENTS_OPERATION_INVALID');
   }
   case 'qq_bili':{


    if(!bot.biliWatch)throw Error('BILI_WATCH_NOT_ALLOWED');
    const watch=bot.biliWatch;
    if(args.operation==='status')return {data:{...watch.brief(),message:watch.statusText()}};
    if(args.operation==='candidates'){


      const limit=Math.max(3,Math.min(20,Number(args.count)||12));
      const topics=Array.isArray(args.topics)?args.topics:String(args.topics||'').split(/[,，、\s]+/).filter(Boolean);
      const list=await watch.candidates({limit,topics});
      return {data:{state:list.length?'ok':'empty',count:list.length,candidates:list,
        notice:list.length
          ?'这些只是候选，你还没看过。挑你自己想看的，可以用 browse+bvids 点名；也可以多看一条、少看一条，或者这次干脆不看。播放量高低不代表你会喜欢。'
          :'这次没捞到候选。可以换个方向搜，或者这次不看。'}};
    }
    if(args.operation==='skip'){

      if(!bot.biliSession)throw Error('BILI_SESSION_UNAVAILABLE');
      if(!bot.biliSession.active)throw Error('BILI_SESSION_IDLE: 现在没有进行中的浏览任务，不需要跳过。');
      const bvid=String(args.bvid||'').trim();
      if(!bvid)throw Error('BILI_SKIP_BVID_REQUIRED');
      const out=watch.recordOutcome(bvid,'skipped',{title:args.title||'',note:args.reason||args.note||''});
      if(!out.ok){
        const say={SKIP_BUDGET_EXHAUSTED:'这次能跳过的额度用完了。要么继续手上这个，要么明确提前结束并说清真实完成数。',
          ALREADY_RECORDED:'这个已经记过结果了，不用重复记。'}[out.code]||out.code;
        return {data:{ok:false,code:out.code,message:say,session:out.session||bot.biliSession.snapshot()}};
      }
      return {data:{ok:true,session:out.session,
        message:`已记为"没兴趣，跳过"。${out.session.line}。跳完就不要无限换片了。`}};
    }
    if(args.operation==='session'){
      return {data:{session:bot.biliSession?.snapshot?.()||null,
        notice:'这是这次浏览的真实计数：看完/没兴趣跳过/请求失败/内容复用分开算。跳过的上限用完就不能再换片，但也不该被逼着硬看。'}};
    }
    if(args.operation==='stop'){
      const result=watch.stop('owner');
      return {data:{ok:result.ok,reason:result.reason,brief:watch.brief(),message:result.message}};
    }
    const topics=Array.isArray(args.topics)?args.topics:String(args.topics||'').split(/[,，、\s]+/).filter(Boolean);

    const started=await watch.start({count:args.count,topics,source:gate.source==='autonomous'?'autonomous':'owner',chat,
      maxDurationSec:Math.max(0,Math.min(4*3600,Math.round(Number(args.minutes)||0)*60)),notify:gate.source!=='autonomous',
      bvids:Array.isArray(args.bvids)?args.bvids.map(String).slice(0,20):[],
      commentSort:args.commentSort==='latest'?'latest':'hot',
      commentPage:Math.max(1,Math.min(5,Number(args.commentPage)||1)),

      target:Number(context._autonomy?.target)||Number(args.target)||0});
    return {data:{ok:started.ok,reason:started.reason||'',message:started.message||'',
      total:started.total||0,remainingToday:started.remainingToday??null,
      picks:(started.picks||[]).map(x=>({bvid:x.bvid,title:x.title,why:x.why})),
      notice:'这只是宿主开始的真实任务，抓取完成或失败后宿主会再发一条结果，不要提前说她看完了。'}};
   }
   case 'bili_frames':{


    if(!bot.biliFrames)throw Error('BILI_FRAMES_NOT_ALLOWED');
    const at=Array.isArray(args.at)?args.at:String(args.at||'').split(/[,，\s]+/).filter(Boolean);
    const grabbed=await bot.biliFrames.grab({bvid:args.bvid,at,count:args.count});


    try{
      const heard=(bot.videoMemory?.sessionForBvid?.(grabbed.bvid,{withinMs:12*3600*1000})?.read?.audioSegments)||[];
      const lastSeg=heard[heard.length-1];
      bot.videoMemory?.attachFrames?.({bvid:grabbed.bvid,
        frames:grabbed.frames.map((frame,index)=>({at:frame.at,path:grabbed.paths[index]})),
        near:lastSeg?{start:lastSeg.start,end:lastSeg.end,key:lastSeg.key,
          text:(lastSeg.excerpt||[]).map(x=>x.text).join('')}:null});
    }catch{}


    const frames=[];
    for(const [index,frame] of grabbed.frames.entries()){
      const entry={...frame};
      if(!autonomous&&bot.media?.enabled&&bot.media.addBytes){
        try{
          const image=await bot.media.addBytes(chat,fs.readFileSync(grabbed.paths[index]),{
            saved:true,owner:String(bot.cfg?.botQQ||'self'),
            label:`视频《${grabbed.title||grabbed.bvid}》${frame.at}秒抽帧`,
            messageId:String(event?.message_id||'')});
          entry.imageId=image.id;
        }catch(error){entry.sendError=String(error.message||'FRAME_ATTACHMENT_FAILED').slice(0,120);}
      }
      frames.push(entry);
    }
    const imageIds=frames.map(x=>x.imageId).filter(Boolean);


    let kept=null;
    if(args.keep===true){
      try{
        const {adoptFrames}=await import('./frame-intake.mjs');


        const {DEFAULT_LIBRARY_ROOT}=await import('./asset-library.mjs');
        kept=await adoptFrames({root:bot.root||process.cwd(),
          bvid:grabbed.bvid,title:String(grabbed.title||''),
          paths:grabbed.paths||[],frames:grabbed.frames||[],
          tags:Array.isArray(args.tags)?args.tags.map(String):[],
          reason:String(args.reason||''),mark:'精选',
          libraryRoot:bot.cfg?.assets?.libraryRoot||DEFAULT_LIBRARY_ROOT});
      }catch(error){kept={ok:false,note:String(error?.message||error).slice(0,140)};}
    }
    return {data:{bvid:grabbed.bvid,title:grabbed.title,duration:grabbed.duration,
      quality:grabbed.quality,frames,imageIds,
      ...(kept?{kept:{added:kept.addedCount||0,deduped:kept.dedupedCount||0,
        tags:kept.tags||[],titleTags:kept.titleTags||[],unknown:kept.unknown||[],note:kept.note||''}}:{}),
      notice:'这些是指定时间点的静帧，不代表整段视频。frames里的imageId已经登记到当前QQ图库；需要发给对方时，用qq_prepare_reply的imageId选中一张，再完成正常回复，宿主会发送真实原图，不要只用文字描述代替。没有imageId的帧尚不可发送，查看sendError，不能声称已经发出。'
        +(kept?(kept.addedCount?`\n这几帧已经收进素材库（标了"精选"），以后做视频能直接取用。`:`\n素材库里已经有这几帧了（没重复收）。`):'')},
      images:grabbed.paths.map(file=>({path:file})),patch:{_toolImageIds:imageIds}};
   }
   case 'bili_audio':{


    if(!bot.biliAudio)throw Error('BILI_AUDIO_NOT_ALLOWED');
    const audio=bot.biliAudio;
    const op=String(args.operation||'status');
    if(op==='status'){
      const bvid=String(args.bvid||'').trim();
      if(!bvid)return {data:{...audio.status(),
        notice:'没有给 bvid，只报本地能力。给 bvid 可以查这个视频有没有可用的独立音轨。'}};
      const probe=await audio.probe({bvid,page:Number(args.page)||1});
      return {data:{...probe,service:audio.status().asr,
        notice:probe.ok
          ?'有可用音轨，可以按区间听。注意：有音轨不等于已经听过，要真的取片段才算。'
          :'这个视频目前听不了，原因见 code；不要用字幕假装听过。'}};
    }
    if(op==='cancel'){


      const before=audio.status().asr;
      const result=audio.asr?.cancel?.()||{ok:false,reason:'ASR_DISABLED'};
      return {data:{ok:!!result.ok,cancelled:!!result.cancelled,was:{ready:before?.ready,queued:before?.queued},
        notice:result.ok?'已经叫停了本地转写进程。刚才那一段算没做完，不能说成听过。':'本地转写服务没在跑，没有可取消的任务。'}};
    }
    if(op==='analyze'||op==='listen'||op==='transcribe'){


      const acOk=typeof bot.power?.onAc==='function'?bot.power.onAc()!==false:true;


      const ownerAsked=!autonomous&&direct&&!!ownerOf()&&String(event?.user_id||'')===ownerOf();
      if(!acOk&&!ownerAsked){
        return {data:{ok:false,state:'deferred',code:'AUDIO_NEEDS_POWER',
          message:'现在在用电池，听声音这件事先不做。',
          notice:'这次没有取音频、也没有转写。如实说"等插上电再听"，不要拿字幕冒充听过，也不要说自己已经在听了。'}};
      }
      const bvid=String(args.bvid||'').trim();
      if(!bvid)throw Error('BILI_AUDIO_BVID_REQUIRED');
      const page=Math.max(1,Number(args.page)||1);
      const start=Math.max(0,Number(args.start)||0);
      const seconds=Math.max(1,Number(args.seconds)||0);
      const end=Math.max(0,Number(args.end)||0);
      const seg=await audio.fetchSegment({bvid,page,start,end,seconds:seconds||undefined,trackId:Number(args.trackId)||0});
      if(!seg.ok){
        const say={AUDIO_NO_TRACK:'这个视频没有可用的独立音轨，听不了；只能读字幕和画面。',
          AUDIO_NO_PAGE:'找不到这个分P。',
          AUDIO_TRACK_PROTECTED:'音轨受保护，不去解密，所以听不了。',
          AUDIO_SEGMENT_TIMEOUT:'取音频超时了，没听到；可以稍后重试或换更短的区间。',
          AUDIO_SEGMENT_FORBIDDEN:'音频地址被拒绝（可能需要重新登录或平台限制），没有绕过。',
          AUDIO_RANGE_INVALID:'这个时间区间取不出音频。'}[seg.code]||`取音频失败：${seg.code}。`;
        return {data:{ok:false,state:'failed',...seg,message:say,
          notice:'这次没有听到声音。不要根据标题、字幕或评论编造听感，也不要说"听过了"。'}};
      }


      const askedToHear=op==='analyze'||args.hear===true;
      const wantHear=askedToHear&&!autonomous;


      let tr=null;
      if(op==='transcribe'||args.transcribe===true||wantHear){
        tr=await audio.transcribe({audio:seg.wav,language:String(args.language||'zh')});
      }

      let heard=null;
      if(wantHear){
        heard=await audio.hearSound({audio:seg.wav,focus:String(args.focus||'sound'),
          timeoutSeconds:Number(args.timeoutSeconds)||0,
          transcript:tr&&tr.ok?String(tr.text||''):''});
      }

      let session=null;
      try{
        session=bot.videoMemory?.recordAudio?.({bvid,sessionId:String(args.sessionId||''),
          segment:{start:seg.range.start,end:seg.range.end,seconds:seg.range.seconds,page:seg.page,
            trackId:seg.track?.id,key:seg.key},

          heard:!!(heard&&heard.ok&&!heard.unsure&&heard.speechCheck?.agree!==false),
          transcript:tr&&tr.ok?tr:null,
          hearing:heard&&heard.ok?heard:null,
          method:heard&&heard.ok?'whisper-asr+qwen2-audio':(tr&&tr.ok?'whisper-asr':'segment-only'),
          uncertain:[tr&&tr.ok&&tr.lowConfidence?`${tr.lowConfidence} 段转写把握不高，可能听错字`:'',
            heard&&heard.ok&&heard.unsure?'音频模型自己也说没把握，别把它的描述当成确定结论':'',
            heard&&!heard.ok?`音频理解没成功：${heard.code||'HEAR_FAILED'}`:''].filter(Boolean).join('；')
        })||null;
      }catch{}
      const payload={ok:true,state:tr&&tr.ok?'transcribed':'downloaded',bvid,page:seg.page,
        title:seg.title,videoDuration:seg.videoDuration,range:seg.range,track:seg.track,key:seg.key,
        bytes:seg.bytes,cached:!!seg.cached,

        powerOverride:acOk?'':'owner_request',
        asr:tr?{ok:!!tr.ok,...(tr.ok?{engine:tr.engine,model:tr.model,device:tr.device,degraded:!!tr.degraded,
          language:tr.language,segments:tr.segments.slice(0,40),text:tr.text,chars:tr.chars,
          speechRatio:tr.speechRatio,charsPerSecond:tr.charsPerSecond,
          lowConfidence:tr.lowConfidence,measurements:tr.measurements,vad:tr.vad,elapsedSeconds:tr.elapsedSeconds}
          :{error:tr.error||tr.code})}:null,


        heardByAudioModel:!!(heard&&heard.ok),
        hearing:heard?{ok:!!heard.ok,state:heard.state||'',
          ...(heard.ok?{engine:heard.engine,model:heard.model,quant:heard.quant,device:heard.device,
            focus:heard.focus,audioSeconds:heard.audioSeconds,heardSeconds:heard.heardSeconds,
            chunks:heard.chunks,chunkSeconds:heard.chunkSeconds,truncated:!!heard.truncated,
            inputFrames:heard.inputFrames,answer:heard.answer,speechCheck:heard.speechCheck,
            unsure:!!heard.unsure,elapsedSeconds:heard.elapsedSeconds}
          :{code:heard.code,note:heard.note||'音频理解没跑成，只有转写和声学测量。'})}:null,
        heardByModel:bot.biliAudio?.canHearAudio?.()===true,
        playbackFile:seg.mp3||seg.wav,
        notice:[
          '这是真的取到了这段声音并切出来的片段，不是字幕。',
          acOk?'':'（这台机器现在靠电池，但这是主人当面点名要听的，所以照做了。）',


          audio.hear?'':'本机没有音频理解模型（已卸载），这轮只有转写文字。',
          tr&&tr.ok?'上面的 asr 是语音转写：它只说明"说了什么"，不说明配乐、音效、语气是什么。':(tr?'转写没成功，只有音频片段本身。':'你这次只要了片段，没要转写。'),
          tr&&tr.ok&&tr.degraded?'注意：这次 GPU 不可用，降级在 CPU 上转写，速度和识别质量都打了折扣。':'',
          tr&&tr.ok&&tr.chars<3?'这段几乎没转出字：可能是纯音乐、纯音效、没人说话，也可能只是没听清。不要据此说"里面在说什么"或"这首歌是什么"。':'',
          heard&&heard.ok
            ?`${heard.model||'音频模型'}（${heard.quant||'?'}）真的听了这 ${heard.heardSeconds||heard.audioSeconds} 秒（${heard.chunks||1} 段，每段最多 ${heard.chunkSeconds||30} 秒）：描述在 hearing.answer 里。可以用它说的音乐/音效/语气，但那是"这段声音听起来怎样"，不是你对整段视频的判断；unsure=true 时就别当成事实。`
            :(audio.hear
              ?'不要在没听过的情况下说配乐、音效、情绪怎样。想判断就用 operation=analyze（会调独立音频模型），或者如实说这次只听（读）到了转写。'
              :'不要在没听过的情况下说配乐、音效、情绪怎样 —— 本机的音频理解模型已经卸载，analyze 也只会回 HEAR_DISABLED；如实说"只有转写"就好。'),


          heard&&heard.ok&&heard.speechCheck?.checked&&heard.speechCheck.agree===false
            ?`注意：音频模型说的人声和转写对不上（${heard.speechCheck.note||'词面不一致'}）。人声内容以转写为准；它说的音乐/音效仍可参考，但别把人声那部分当成事实。`
            :'',


          heard&&heard.ok&&heard.speechCheck?.langMismatch&&heard.speechCheck.agree!==false
            ?`提示：音频模型把语种说错了（它说是${heard.speechCheck.langClaim||'别的语言'}），但复述的内容与转写一致；转述时说"内容"就好，别跟着它把语种说成${heard.speechCheck.langClaim||'外语'}。`
            :'',
          tr&&tr.ok&&tr.speechRatio>=0.3&&heard&&heard.ok&&/没有人在说话|没有人说话|无人说话/.test(heard.answer||'')
            ?'注意：音频模型说没人说话，但转写明明白白有 ${} 字人声。两句冲突时以转写为准说"有人在说话"，同时可以说音频模型这次漏听了人声——不要反过来否认有人说话。'
              .replace('${}',String(tr.chars||0))
            :'',
          askedToHear&&autonomous?'这次是自己刷到的、不是主人点名要听，所以没调音频模型：只能按转写说"说了什么"，别说配乐、音效、语气。':'',
          audio.hear
            ?'主对话模型本身收不到音频（heardByModel=false），所以别说"我自己听到了"；说"我让音频模型听了一段"才准确。'
            :'主对话模型本身收不到音频（heardByModel=false），本机也没有音频理解模型：所以"我自己听到了"和"我让音频模型听了一段"这两句现在都不成立，你手上只有转写文字。',
          '没听到的区间不要推成整段结论；想确认就再听一段。'
        ].filter(Boolean).join(' '),
        session:session?{id:session.id,depth:session.depth,caveats:session.caveats}:null};


      return {data:payload};
    }
   }
   case 'bili_interact':{


    let mention=null,mentionNote='';
    if(args.mentionOwner){
      try{
        const account=bot.biliOwner||{verified:false};
        mention=bot.biliShare?.mentionFor?.(account)||null;
        if(!mention)mentionNote='主人 B 站账号还没核实，这次不带 @，也不会声称通知过。';
      }catch{mentionNote='@ 主人时出错，这次不带 @。';}
    }
    if(mention&&String(args.operation||'')==='comment'&&args.text&&!String(args.text).includes(mention.text.trim())){
      args={...args,text:String(args.text)+' '+mention.text.trim()};
    }


    if(!bot.biliInteract)throw Error('BILI_INTERACT_UNAVAILABLE');
    const result=await bot.biliInteract.call({operation:args.operation,bvid:args.bvid,
      count:args.count,folderId:args.folderId,text:args.text,confirm:args.confirm,
      publish:args.publish,chat,source:gate.source,reason:args.reason,
      root:args.root,parent:args.parent,mention});
    return {data:{...result,...(mentionNote?{mentionNote}:{}),
      ...(mention?{mention:{mid:mention.mid,name:mention.name}}:{})}};
   }
   case 'bili_share':{

    if(!bot.biliShare)throw Error('BILI_SHARE_UNAVAILABLE');
    const bvid=String(args.bvid||'').trim();
    if(!bvid)throw Error('BILI_SHARE_BVID_REQUIRED');
    if(args.operation==='status')return {data:{pending:bot.biliShare.pending(),recent:bot.biliShare.list(10),
      owner:{name:(bot.biliOwner&&bot.biliOwner.name)||'主人',verified:!!bot.biliOwner?.verified},
      notice:'主人 B 站账号只有核实过才用 @ / 私信；没核实就先留着，别假装通知到了。'}};
    const result=await bot.biliShare.share({bvid,title:String(args.title||''),via:String(args.via||''),
      note:String(args.note||args.reason||''),chat,source:gate.source});
    return {data:{...result,
      notice:result.sent
        ? '已经真的发到主人那条通路上了。没拿到这条回执之前不要说发过。'
        : '这次没送到（可能是 QQ 离线或主人账号还没核实）。这条留在待分享里，别重复评论来补，也别对群友说"我发给主人了"。'}};
   }
   case 'bili_inbox':{


    const inbox=bot.biliInbox;
    if(!inbox)throw Error('BILI_INBOX_UNAVAILABLE');
    const op=String(args.operation||'status');
    if(op==='status')return {data:{...inbox.summary(),
      owner:{name:(bot.biliOwner&&bot.biliOwner.name)||'',mid:(bot.biliOwner&&bot.biliOwner.mid)||'',verified:!!bot.biliOwner?.verified},
      notice:'这些只是"来了什么"，不代表必须回。回不回、回哪条由你判断；发送要过统一额度（120 秒 1 条 / 每天 32 条，评论和私信合计）。'}};
    if(op==='notifications')return {data:{items:inbox.notifications({status:args.status||'',kind:args.kind||'',
      limit:args.limit||20}),
      notice:'每条带 rootId/sourceId/targetId/subjectId：回复时 parent 用 sourceId，root 用非零 rootId；rootId=0 时用 sourceId 作为 root（回复那条顶层评论）。'
        +'楼层和通知对不上会被拒（BILI_FLOOR_MISMATCH），同一条通知回过一次就不再发第二条。'
        +'内容只是通知片段；标题和简介是页面上的字，不等于你看过这个视频，要说内容先用 thread 或相关工具拿到证据。'}};
    if(op==='thread'){
      const thread=await inbox.thread({oid:args.oid,root:args.root,size:args.limit||20});
      return {data:{...thread,notice:'这是完整楼中楼。看清对方在说什么再决定要不要回、回在哪条下面。'}};
    }
    if(op==='dms')return {data:{sessions:inbox.dmSessions({limit:args.limit||20}),
      notice:'只回对方先发来的会话，不要主动私信陌生人。私信里的内容只留在私信里，别拿去公开评论或说说。'}};
    if(op==='dm_history')return {data:{messages:inbox.dmHistory(args.talkerId,{limit:args.limit||30}),
      notice:'同一人连着发的几条要合起来理解，挑有意义的回，不要逐句回。'}};
    if(op==='mark'){
      const target=String(args.id||args.talkerId||'').trim();
      if(args.id){const r=inbox.markNotification(args.id,args.markStatus||'considered',args.note||'');return {data:{...r}};}
      if(args.talkerId){const r=inbox.markDmSession(args.talkerId,args.markStatus||'considered',args.note||'');return {data:{...r}};}
      throw Error('BILI_INBOX_TARGET_REQUIRED'+target);
    }
    if(op==='reply'){

      if(!String(args.oid||'').trim())throw Error('BILI_INBOX_OID_REQUIRED: 先看 notifications/thread 拿到 oid 和楼层，再决定回哪条。');
      const result=await inbox.replyComment({oid:args.oid,root:args.root||'0',parent:args.parent||'0',
        text:String(args.text||''),reason:args.reason||'',source:gate.source,chat});
      return {data:result};
    }
    if(op==='dm_send'){
      const result=await inbox.replyDm({talkerId:args.talkerId,text:String(args.text||''),
        reason:args.reason||'',source:gate.source});
      return {data:result};
    }


    if(op==='pending_unknown'){
      const items=inbox.pendingUnknown({limit:args.limit||20});
      return {data:{items,
        notice:items.length
          ?'这些是"发了但不确定平台收到没有"的回复，它们还占着额度。用 verify 一条条核（要先看到远端真实状态才算数）；核清楚之前不要重发。'
          :'没有待核的发送。'}};
    }
    if(op==='verify'){
      const result=await inbox.verifyUnknown(String(args.budgetId||args.id||''),{expect:String(args.expect||'')});
      return {data:result};
    }
    if(op==='verify_all'){
      return {data:await inbox.reconcile({limit:Math.max(1,Math.min(10,Number(args.limit)||5))})};
    }
    throw Error('BILI_INBOX_OPERATION_UNKNOWN');
   }
   case 'qq_sticker':{


    const lib=bot.stickers;
    if(!lib)throw Error('STICKER_UNAVAILABLE');
    const operation=String(args.operation||'search');
    if(operation==='search'){
      const query=String(args.query||'').trim().slice(0,80);

      const rows=await lib.search(query,{limit:Math.max(1,Math.min(6,Number(args.limit)||4))});
      const usable=rows.filter(row=>lib.usableIn(row,chat)&&lib.memeOk(row));
      return {data:{state:usable.length?'found':'empty',query,
        stickers:usable.map(row=>({id:row.id,kind:row.kind,label:row.label,description:row.description,usage:row.usage,
          animated:!!row.animated,frames:Number(row.frames)||0,
          used:Number(row.uses)||0,similarity:row.similarity===null||row.similarity===undefined?undefined:Number(Number(row.similarity).toFixed(3))})),
        notice:usable.length
          ?'只能从这些 id 里选。想确认某张到底画的是什么、或者它是动图，先用 look 看几帧；定了再用 send 发。不要编造 id，一条回复最多一张。'
          :'架子上没有合适的图。不要假装发了，也不要用文字描述一张并不存在的图；截图、屏幕照、文档这类办公图本来就不在图架的可发范围内，别拿它们凑数。'}};
    }
    if(operation==='look'){


      const id=String(args.id||'').trim();
      if(!id)throw Error('STICKER_ID_REQUIRED');
      const row=lib.get(id);
      if(!row)throw Error('STICKER_NOT_FOUND');
      if(!lib.usableIn(row,chat))throw Error('STICKER_NOT_ALLOWED_HERE');
      const result=await lib.framesOf(row.id);
      return {data:{id:row.id,kind:row.kind,label:row.label,description:row.description,usage:row.usage,
        animated:!!row.animated,frames:result.frames.length,
        durationMs:Number(result.info?.durationMs)||0,
        totalFrames:Number(result.info?.frames)||0,
        note:result.still
          ?'这是那张静态图。只按画面里真实看到的描述，看不清就说看不清。'
          :`这些是同一张动图按时间顺序抽的 ${result.frames.length} 个瞬间（全片 ${Number(result.info?.frames)||'若干'} 帧，按时长等距取样），仍然不是全部画面。要给它写描述就用 tag，按你真实看到的写。`},


        images:result.frames.map(file=>({path:file}))};
    }
    if(operation==='send'){
      const id=String(args.id||'').trim();
      if(!id)throw Error('STICKER_ID_REQUIRED');
      const row=lib.get(id);
      if(!row)throw Error('STICKER_NOT_FOUND');
      if(!lib.usableIn(row,chat))throw Error('STICKER_NOT_ALLOWED_HERE');

      if(!lib.memeOk(row))throw Error('STICKER_NOT_MEME_MATERIAL');

      const guard=lib.canSend?lib.canSend(chat,row.id):{ok:true};
      if(!guard.ok)throw Error(guard.code);
      const file=lib.filePath(row);
      const sent=await bot.reply(event,'','direct','','',[],file);
      if(!sent)throw Error('STICKER_SEND_FAILED');
      lib.noteSend?.(chat,row.id);
      lib.markUsed(row.id);
      return {data:{ok:true,id:row.id,kind:row.kind,
        notice:'这张图已经作为单独一条消息发出。本条回复不用再描述图片，也别再说“这就发”。'}};
    }
    if(operation==='collect'){


      const id=String(args.id||'').trim();
      if(!id)throw Error('STICKER_ID_REQUIRED');
      if(!bot.media?.enabled)throw Error('IMAGE_LIBRARY_DISABLED');
      const item=bot.media.get(chat,id);
      if(!item)throw Error('IMAGE_NOT_AVAILABLE');
      const file=bot.media.files(chat,item).original;
      const saved=lib.collect([{...item,path:file,source:item.source||'image',
        sticker:!!item.sticker,animated:!!item.animated}],
        {chat,user:String(event?.user_id||''),description:String(args.description||''),allowAny:true});
      if(!saved.length)throw Error('STICKER_COLLECT_FAILED');
      return {data:{ok:true,id:saved[0].id,kind:saved[0].kind,label:saved[0].label||'',usage:saved[0].usage,
        notice:saved[0].usage==='meme'
          ?(saved[0].description?'已经收好，也按你的描述标好了。':'已经收进图架，可以拿去斗图。想给它补一句客观描述就用 tag。')
          :'已经收进图架，但这张被判定为不适合斗图的图（截图/屏幕/文档类），只能看不能发。'}};
    }
    if(operation==='tag'){
      const id=String(args.id||'').trim();
      if(!id)throw Error('STICKER_ID_REQUIRED');
      const row=lib.tag(id,String(args.description||''),String(args.usage||''));
      return {data:{ok:true,id:row.id,description:row.description,usage:row.usage,
        notice:row.usage==='meme'
          ?'描述已存下，以后按这个意思就能找回来。'
          :'描述已存下；这张不算斗图素材，只当资料留着。'}};
    }
    throw Error('STICKER_OPERATION_INVALID');
   }
   case 'video_memory':{


    const vm=bot.videoMemory;
    if(!vm)throw Error('VIDEO_MEMORY_UNAVAILABLE');
    const op=String(args.operation||'list');
    if(op==='brief'){


      const bvid=String(args.bvid||'').trim();
      const sessionId=String(args.sessionId||'').trim();
      if(!bvid&&!sessionId)throw Error('VIDEO_MEMORY_TARGET_REQUIRED');
      const digest=vm.videoDigest({bvid,limit:1});
      const row=digest.rows[0]||null;
      const target=bvid||row?.session?.bvid||'';
      const cards=bvid&&bot.biliStore?bot.biliStore.cards(bvid,{limit:12}).map(x=>({kind:x.kind,page:x.page,text:x.text})):[];
      const actions=target?vm.recentActions({limit:8,bvid:target}):[];
      return {data:{
        video:row?{bvid:row.session.bvid,title:row.session.title,url:row.session.url,watchedAt:row.session.watchedAt,
          depth:row.session.depth,status:row.session.statusLabel,read:row.session.read,caveats:row.session.caveats,
          summary:row.summary.label}:null,
        notes:row?row.notes.map(note=>({id:note.id,kind:note.kind,kindLabel:note.kindLabel,text:note.text,at:note.at})):[],
        cards:cards.map(card=>({kind:card.kind,page:card.page,text:card.text})),
        actions:actions.map(a=>({kind:a.kind,state:a.state,reason:a.reason,source:a.source,at:a.at})),
        audio:row?.session?.read?.audio?{heard:!!row.session.read.audioHeard,transcribed:!!row.session.read.audioTranscript,
          segments:row.session.read.audioSegments||[],uncertain:row.session.read.audioUncertain||''}:{heard:false},
        notice:row
          ?'video.read 是当时真实读到的范围，caveats 是没读到的部分；actions 是你对它做过的动作和回执（state=ok 才是真的生效）。不要再重复查同样的东西。'
          :'本机没有这个视频的观看记录，可以先抓取再判断。'
      }};
    }
    if(op==='subtitle'){

      const bvid=String(args.bvid||'').trim();
      if(!bvid)throw Error('VIDEO_MEMORY_TARGET_REQUIRED');
      const got=vm.subtitleLines({bvid,page:Number(args.page)||1,from:Number(args.from)||0,
        to:Number(args.to)||0,limit:Number(args.limit)||40});
      if(!got.total)return {data:{ok:false,bvid,total:0,
        notice:'这个视频没有按句存下的字幕，所以回答不了"第几句是什么"。可以说没存到，或者用 bili_audio 取那一段的声音来听。'}};
      return {data:{ok:true,bvid,page:Number(args.page)||1,total:got.total,lines:got.lines,
        notice:'lines.index 是这一分P里的第几句（从 1 开始），start/end 是秒。要第 N 句就取 index=N 那条，别自己数。'}};
    }
    if(op==='list'){
      const days=Math.max(1,Math.min(90,Number(args.days)||7));
      const digest=vm.videoDigest({bvid:String(args.bvid||''),q:String(args.query||''),
        from:Date.now()-days*86400000,kind:String(args.kind||''),
        limit:Math.max(1,Math.min(20,Number(args.limit)||8))});
      return {data:{days,total:digest.total,videos:digest.rows.map(row=>({
        sessionId:row.session.id,bvid:row.session.bvid,title:row.session.title,watchedAt:row.session.watchedAt,
        depth:row.session.depth,status:row.session.statusLabel,
        cards:{inserted:row.session.cards.inserted,updated:row.session.cards.updated},
        read:row.session.read,summary:row.summary.label,
        notes:row.notes.map(note=>({id:note.id,kind:note.kind,kindLabel:note.kindLabel,text:note.text})),
        frames:row.assets.map(asset=>({bvid:asset.bvid,at:asset.at}))
      })),notice:'这些是本机真实记录。搜到、读了标题、读过字幕、看过几帧是不同深度，按 read 说，不要把部分读取说成看完。'}};
    }
    if(op==='read'){
      const bvid=String(args.bvid||'').trim();
      const sessionId=String(args.sessionId||'').trim();
      if(!bvid&&!sessionId)throw Error('VIDEO_MEMORY_TARGET_REQUIRED');
      const digest=vm.videoDigest({bvid,limit:1});
      const row=digest.rows[0];
      if(!row)return {data:{video:null,notice:'本机没有这个视频的观看记录。'}};
      return {data:{video:{sessionId:row.session.id,bvid:row.session.bvid,title:row.session.title,
        url:row.session.url,watchedAt:row.session.watchedAt,depth:row.session.depth,status:row.session.statusLabel,
        read:row.session.read},cards:row.cards.map(card=>({id:card.id,kind:card.kind,text:card.text,change:card.change})),
        notes:row.notes,frames:row.assets.map(asset=>({bvid:asset.bvid,at:asset.at})),
        notice:'cards.change：new=这次新增，updated=这次更新，existing=只是引用旧卡。notes 里 origin=card 表示从知识卡引用，model 表示你自己写的。'}};
    }
    if(op==='history'){
      const id=String(args.id||'').trim();if(!id)throw Error('VIDEO_NOTE_ID_REQUIRED');
      const note=vm.getNote(id);if(!note)throw Error('VIDEO_NOTE_NOT_FOUND');
      return {data:{note,history:vm.noteHistory(id)}};
    }
    if(op==='note'||op==='update'){
      const kind=String(args.kind||'reflection');
      if(op==='update'){
        const id=String(args.id||'').trim();if(!id)throw Error('VIDEO_NOTE_ID_REQUIRED');
        const result=vm.updateNote(id,{text:String(args.text||''),kind:String(args.kind||''),reason:String(args.reason||'')});
        return {data:{...result,notice:result.changed?'改好了，旧版本留在修改历史里。':'内容没变。'}};
      }
      const result=vm.note({sessionId:String(args.sessionId||''),bvid:String(args.bvid||''),
        kind,text:String(args.text||''),origin:'model',cardId:String(args.cardId||'')});
      return {data:{...result,notice:result.reused
        ?'这条和已有笔记一样，没有重复记，算引用已有记忆。'
        :'记下了。视频知识、你自己的看法、兴趣变化和疑问要分开写，别把视频里的第三方经历写成你或群友的经历。'}};
    }
    if(op==='delete'){
      const id=String(args.id||'').trim();if(!id)throw Error('VIDEO_NOTE_ID_REQUIRED');
      const result=vm.deleteNote(id,{reason:String(args.reason||'')});
      const posts=bot.qzonePublisher?.references?.({kind:'video_note',id})||[];
      return {data:{...result,posts,notice:posts.length
        ?`笔记删了，但有 ${posts.length} 条已经发布的说说引用过它；已经发出去的内容不会自动撤回。`
        :'笔记已删除，没有说说引用它。'}};
    }
    throw Error('VIDEO_MEMORY_OPERATION_INVALID');
   }
   case 'qq_agent':{


    const owner=ownerOf();
    if(!owner||String(event?.user_id||'')!==owner||event?.message_type!=='private')
      throw Error('AGENT_OWNER_ONLY');
    const jobs=bot.agentJobs;
    if(!jobs)throw Error('AGENT_UNAVAILABLE');
    const op=String(args.operation||'status');
    if(op==='start'){
      const out=jobs.start({task:String(args.task||''),chat,actor:String(event.user_id||''),
        title:String(args.title||''),workdir:String(args.workdir||''),sandbox:String(args.sandbox||'')});
      if(!out.ok)throw Error(out.code);
      try {
        await bot.notifyTask?.({event,taskKey:`agent:${out.job.id}`,state:'started',
          text:`收到，我先做这个：「${out.job.title || String(args.task||'').slice(0,36)}」。跑完或真卡住了再告诉你。`});
      } catch(error) {

        bot.update({lastTaskNoticeError:String(error?.message||error).slice(0,160)});
      }


      return {data:{job:out.job,
        notice:'宿主已经把开工消息发给主人了。这是内部回执，不要再另发“交出去了”“它还在跑”一类确认；也先不要查旧作业。等宿主在完成或失败时自动通知，之后若主人追问再用 operation=status。'},
        patch:{_qqActionSent:true,_qqAgentStarted:true}};
    }
    if(op==='say'){
      const id=String(args.id||'').trim();if(!id)throw Error('AGENT_ID_REQUIRED');
      const out=jobs.say({id,text:String(args.text||''),chat});
      if(!out.ok)throw Error(out.code);
      return {data:{job:out.job,notice:'补给它了，等它回。'}};
    }
    if(op==='cancel'){
      const id=String(args.id||'').trim();if(!id)throw Error('AGENT_ID_REQUIRED');
      const out=jobs.cancel({id,chat,reason:'AGENT_CANCELLED_BY_BOT'});
      if(!out.ok)throw Error(out.code);
      return {data:{job:out.job,notice:'叫停了，这次没跑完的部分不算数。'}};
    }
    if(op==='list')return {data:{jobs:jobs.list({chat,limit:Number(args.limit)||5})}};
    const one=jobs.status({id:String(args.id||'').trim(),chat});
    if(!one.ok)throw Error(one.code);
    return {data:{job:one.job,recent:one.tail,
      notice:one.job.running?'还在跑，没有结论。':(one.job.status==='done'
        ?'这条跑完了：lastText 是它自己的话，照它说的讲；它说是推测就别当成已验证。'
        :`这条没跑成（${one.job.status}），原因在 error 里，照实说。`)}};
   }
   case 'qq_self':{


    const state=bot.selfState;
    if(!state)throw Error('SELF_STATE_UNAVAILABLE');
    const op=String(args.operation||'read');
    if(op==='read'){
      return {data:{profile:state.effective(),summary:state.promptSummary(),
        versions:{current:state.effective().version,reviewDone:state.effective().reviewDone,recent:state.history(5)},
        notice:'兴趣的 source：owner=主人定的、system_initial=旧的初始值（你可以自己重评）、self=你选的、experience=有真实经历、unknown=来源没记录。想改就 operation=update。'}};
    }
    if(op==='history')return {data:{history:state.history(Number(args.version)||20)}};
    if(op==='rollback'){
      const version=Number(args.version||0);
      if(!version)throw Error('SELF_ROLLBACK_VERSION_REQUIRED');
      const result=await state.rollback(version,{by:gate.source,reason:String(args.reason||'')});
      try{await bot.onSelfUpdated?.('rollback');}catch{}
      return {data:{...result,profile:state.effective(),
        notice:`已经回到第 ${version} 版，现在记为第 ${result.version} 版；回滚本身也留了记录。`}};
    }
    if(op==='update'){

      const ownerBlocks=state.effective().ownerBlocks||[];
      if(Array.isArray(args.blocks)&&ownerBlocks.length){
        const next=new Set(args.blocks.map(x=>String(x?.text??x)));
        const dropped=ownerBlocks.filter(x=>!next.has(x));
        if(dropped.length)throw Error('OWNER_BLOCK_IMMUTABLE');
      }
      const patch={};
      for(const key of ['selfDescription','interests','exploration','blocks','habits']){
        if(args[key]!==undefined)patch[key]=args[key];
      }
      const result=await state.update(patch,{by:gate.source,reason:String(args.reason||'')});
      if(result.changed){try{await bot.onSelfUpdated?.('update');}catch{}}
      const profile=state.effective();
      return {data:{...result,profile,summary:state.promptSummary(),
        notice:result.changed
          ?'已经存下了，之后聊天和 B 站选片都按这一版来。'
          :'这些内容和现在一样，没有生成新版本。'}};
    }
    throw Error('SELF_OPERATION_INVALID');
   }
   case 'qq_preference':{


    const store=bot.memory?.store;
    if(!store)throw Error('PREFERENCE_UNAVAILABLE');
    const isPrivate=String(chat).startsWith('private:');
    const asked=String(args.chat||'').trim();
    const target=asked||(isPrivate?'':String(chat));
    if(!target)throw Error('PREFERENCE_CHAT_REQUIRED');
    if(!/^\d{5,12}$/.test(target))throw Error('PREFERENCE_CHAT_INVALID');
    const current=store.setting(target,'social')||{};
    if(String(args.operation||'set')==='get')return {data:{chat:target,social:current,paused:!!store.setting(target,'paused')}};
    const mode=String(args.mode||'quiet');
    if(!['quiet','active','muted'].includes(mode))throw Error('PREFERENCE_MODE_INVALID');
    const next={...current};
    if(mode==='quiet')next.activeMode=false;
    if(mode==='active')next.activeMode=true;
    if(mode!=='muted')store.setting(target,'paused',false);
    store.setting(target,'social',next);
    if(mode==='muted')store.setting(target,'paused',true);
    try{store.audit(chat,String(event?.user_id||'owner'),'preference_set',{target,mode});}catch{}
    return {data:{ok:true,chat:target,mode,social:next,paused:!!store.setting(target,'paused'),
      notice:mode==='muted'?'这个群已完全停止发言。':mode==='active'?'这个群恢复积极参与。':'这个群改成少主动说话，被叫到仍会回。'}};
   }
   case 'qq_context':{
    let data;
    if(args.kind==='identity')data=context.hostIdentity;
    if(args.kind==='permissions')data=direct&&event&&!event._mixedBatch&&bot.moderation.enabled?await bot.moderation.context(event):{enabled:false};
    if(args.kind==='relationships')data=(bot.memory.store?.relationships(chat)||[]).filter(x=>!args.userId||String(x.user)===args.userId).slice(-12);
    if(args.kind==='images'){


      try{
        data=bot.media.enabled?
          ((args.query||args.userId)?bot.media.library(chat,String(args.query||''),{user:args.userId||'',limit:12}):bot.media.catalog(chat)):[];
      }catch{data=[];}


      if(!data.length&&!args.userId&&!autonomous&&bot.media?.enabled&&bot.media.addBytes){
        const query=String(args.query||'').toLowerCase();
        const assets=(bot.videoMemory?.recentAssets?.(50)||[]).filter(x=>x.kind==='frame'&&fs.existsSync(x.path));
        const score=x=>Number(!!query&&query.includes(String(x.bvid).toLowerCase()))*4+Number(!!query&&query.includes(String(x.at)));
        assets.sort((a,b)=>score(b)-score(a));
        for(const asset of assets.slice(0,6)){
          try{
            const label=`视频《${asset.title||asset.bvid}》${asset.at}秒抽帧`;
            const item=await bot.media.addBytes(chat,fs.readFileSync(asset.path),{saved:true,
              owner:String(bot.cfg?.botQQ||'self'),label,messageId:String(event?.message_id||'')});
            data.push({id:item.id,imageId:item.id,label,bvid:asset.bvid,at:asset.at,source:'video_frame',present:true,
              description:'已登记为当前QQ对话的图片附件，可用qq_image查看，再用qq_prepare_reply(imageId)发送原图。'});
          }catch{}
        }
      }
    }
    if(args.kind==='poke_targets')data=context.pokeTargets;
    if(args.kind==='first_message')data={record:bot.memory.firstUserMessage(chat,args.userId||String(event?.user_id||''))||null,
      notice:'只代表本机保留的最早消息，不是QQ账号创建以来第一句。'};
 return {data:data??{}};
   }
   case 'qq_image':{
    if(!bot.media.enabled||!bot.media.find(chat,args.imageId))throw Error('IMAGE_NOT_AVAILABLE');
    const images=bot.media.attachments(chat,[args.imageId]);
    return {data:{imageId:args.imageId,status:images.length?'loaded':'unavailable'},images,patch:{_toolImageIds:[args.imageId]}};
   }
   case 'qq_ocr':{


    if(!bot.ocr?.enabled)throw Error('OCR_UNAVAILABLE');
    const wanted=args.imageId?[String(args.imageId)]:[...(event?._imageIds||[])].slice(-4);
    if(!wanted.length)throw Error('OCR_NO_IMAGES');
    const lines=[];let read=0;
    for(const [index,id] of wanted.entries()){
      const found=bot.media.enabled?bot.media.find(chat,id):null;
      const image=found?bot.media.attachments(chat,[id])[0]:null;
      if(!image?.path)throw Error('IMAGE_NOT_AVAILABLE');
      const one=await bot.ocr.recognize({file:image.path,maxChars:Number(args.maxChars)||0});
      const name=image.label||id;
      if(one.ok){read+=1;lines.push(`第${index+1}张图（${name}）：\n${one.text}`);}
      else lines.push(`第${index+1}张图（${name}）：没读出文字（${one.code}）`);
    }
    return {data:{count:wanted.length,read,status:read?'loaded':'unavailable',
      notice:'只读出图里的文字，颜色、表情、构图、谁在做什么都读不出来，别把这些字当成你看到的画面。',
      text:lines.join('\n')}};
   }
   case 'qq_model':{


    const switcher=bot.modelSwitch;
    if(!switcher)throw Error('MODEL_SWITCH_UNAVAILABLE');
    const owner=ownerOf();
    if(!owner||String(chat)!=='private:'+owner)throw Error('MODEL_SWITCH_PRIVATE_ONLY');
    const operation=String(args.operation||'status');
    if(operation==='status'){
      const now=await switcher.describe({fresh:false});
      return {data:{...now,notice:now.supportsImages?'当前模型能看图。':'当前模型看不了图；要看画面就用 operation=vision 换一个能看的。'}};
    }
    if(!['switch','vision'].includes(operation))throw Error('MODEL_SWITCH_OPERATION_INVALID');
    const result=operation==='vision'
      ?await switcher.switchToVision({reason:'vision'})
      :await switcher.switchTo(String(args.model||''),{reason:String(args.reason||'self')});
    return {data:{...result,
      notice:result.changed
        ?`已换成 ${result.to}（${result.supportsImages?'能看图':'看不了图'}）。${result.live?'下一句就用新模型答。':'重启后才生效。'}不会自己切回来，要换回来说一声。`
        :`本来就是 ${result.to}，没变。`}};
   }
   case 'qq_avatar':{
    if(!context.avatarAllowed||!context.avatarTargets.some(x=>x.id===args.userId))throw Error('AVATAR_TARGET_NOT_ALLOWED');
    const imageId=await bot.avatars.read(chat,args.userId,bot.media);
    const images=bot.media.attachments(chat,[imageId]);
    return {data:{userId:args.userId,imageId,status:images.length?'loaded':'unavailable'},images,
      patch:{imageNotes:[],_avatarImageIds:[imageId],_toolImageIds:[imageId]}};
   }
   case 'qq_browser':{


    if(!context.browserAllowed)throw Error('BROWSER_NOT_ALLOWED');
    const viewOnly=args.type==='none';
    const result=await bot.browser.act(chat,viewOnly?{...args,type:args.url?'open':'screenshot'}:args,{allowTest:context.browserTestAllowed});
    return {data:{status:'completed',...(viewOnly?{readOnly:true}:{}),url:result?.url,title:result?.title},
      images:result?.imagePath?[{path:result.imagePath}]:[],patch:{_browserImagePath:result?.imagePath||''}};
   }
   case 'qq_draw':{


    if(!context.doubaoImageAllowed||!args.prompt?.trim())throw Error('DRAW_NOT_ALLOWED');
    const result=await bot.queueDoubaoImage(event,chat,args);


    return {data:{jobId:result.job_id,provider:result.provider||bot.doubao.provider||'doubao',status:'queued',
      notice:'尚未生成完成，后台等待图片后会发送，不要再次提交。'+(result.guardNote?` ${result.guardNote}`:'')},
      patch:{_imageQueued:true}};
   }
   case 'qq_manage':{

    if(!direct||!event||event._mixedBatch||!bot.moderation.enabled)throw Error('MANAGEMENT_NOT_ALLOWED');
    const result=await bot.moderation.decision(event,args);
    return {data:result||{handled:false},patch:{_managementResult:result}};
   }
   case 'qq_recall':{


    const list=selfSentMessages(bot,chat);
    const stillAllowed=list.filter(row=>Date.now()-row.at<=RECALL_WINDOW_MS);
    if(String(args.operation||'list')==='list'){
      return {data:{state:stillAllowed.length?'available':'none',

        messages:stillAllowed.map(row=>({messageId:row.messageId,ageSeconds:Math.round((Date.now()-row.at)/1000),
          text:row.text})),
        windowSeconds:Math.round(RECALL_WINDOW_MS/1000),
        notice:stillAllowed.length
          ?'这些是你刚发的、还来得及撤回的。要撤哪条就用它的 messageId 再调一次（operation=recall）。'
          :'你现在没有刚发出去、还来得及撤回的消息。别去撤更早的，QQ 不会允许。'}};
    }
    if(String(args.operation||'')!=='recall')throw Error('RECALL_OPERATION_INVALID');
    const id=String(args.messageId||'').trim();
    if(!id)throw Error('RECALL_MESSAGE_ID_REQUIRED');

    const target=stillAllowed.find(row=>String(row.messageId)===id);
    if(!target){

      if(list.some(row=>String(row.messageId)===id))throw Error('RECALL_TOO_LATE');
      throw Error('RECALL_NOT_YOURS');
    }
    const age=Date.now()-Number(target.at||0);
    await bot.api.call('delete_msg',{message_id:Number(id)});

    forgetSentMessage(bot,chat,id);
    return {data:{ok:true,messageId:id,ageSeconds:Math.round(age/1000),
      notice:'那条已经撤回。撤回后不用解释"我刚才撤回了什么"；如果是说错了，'
        +'用一句话把意思说对就好。'}};
   }
   case 'qq_outreach':{


    const owner=ownerOf();
    if(!owner)throw Error('OUTREACH_OWNER_UNKNOWN');
    const kind=String(args.kind||'text');
    if(!['text','voice','image'].includes(kind))throw Error('OUTREACH_KIND_INVALID');
    const text=String(args.text||'').trim();
    if(!text&&kind==='text')throw Error('OUTREACH_TEXT_REQUIRED');
    if(text.length>OUTREACH_MAX_CHARS)throw Error('OUTREACH_TEXT_TOO_LONG');

    const ledger=bot.outreachLedger;
    const settings=bot.outreachSettings?.()||{};


    const ownerAsked = String(event?.user_id || '') === owner && direct;
    const gate=assess({settings,ledger,text,kind,ref:String(args.imageId||'')});
    if(!gate.ok&&gate.code!=='OUTREACH_DISABLED'){


      const waived=['OUTREACH_QUIET_HOURS','OUTREACH_COOLDOWN','OUTREACH_HOURLY_LIMIT','OUTREACH_DAILY_LIMIT'];
      if(!(ownerAsked&&waived.includes(gate.code)))throw Error(gate.code);
    }else if(!gate.ok){
      throw Error(gate.code);
    }


    let voiceFile='',imageFile='';
    if(kind==='voice'){
      const voiceText=text||String(args.text||'').trim();
      if(!voiceText)throw Error('OUTREACH_TEXT_REQUIRED');
      const settings2=bot.cfg.voiceOutput||{};
      if(settings2.enabled!==true)throw Error('CUSTOM_VOICE_DISABLED');
      bot.voiceSynthesizer??=(settings2.provider==='breeze-tts-2')
        ?new (await import('./breeze-voice.mjs')).BreezeVoiceSynthesizer(settings2)
        :new (await import('./speech-output.mjs')).QwenVoiceSynthesizer(settings2);
      const audio=await bot.voiceSynthesizer.synthesize(voiceText.slice(0,Number(settings2.maxChars)||600));
      voiceFile=audio?.file||'';
      if(!voiceFile)throw Error('OUTREACH_VOICE_FAILED');
    }
    if(kind==='image'){
      const imageId=String(args.imageId||'').trim();
      if(!imageId)throw Error('OUTREACH_IMAGE_ID_REQUIRED');

      const outgoing=bot.media?.enabled?bot.media.outgoing(owner,imageId):null;
      if(!outgoing)throw Error('OUTREACH_IMAGE_UNAVAILABLE');
      imageFile=String(outgoing.data?.file||'').replace(/^file:\/\//,'');
      if(!imageFile)throw Error('OUTREACH_IMAGE_UNAVAILABLE');
    }

    const id=createHash('sha256')
      .update(JSON.stringify([owner,kind,String(args.imageId||''),text,Date.now()])).digest('hex').slice(0,32);
    const message=buildOutgoing({text,imageFile,voiceFile});
    if(!message.length)throw Error('OUTREACH_EMPTY');


    ledger?.record({id,kind,text,prompt:text,ref:String(args.imageId||''),
      chat:`private:${owner}`,state:'attempted',
      payload:JSON.stringify(message)});
    let sent;
    try{
      sent=await bot.api.call('send_private_msg',{user_id:Number(owner),message});
    }catch(error){
      ledger?.update(id,'failed',{error:String(error.message||error)});
      throw error;
    }

    if(sent?.message_id===undefined||sent?.message_id===null){
      ledger?.update(id,'failed',{error:'OUTREACH_UNCONFIRMED'});
      throw Error('OUTREACH_UNCONFIRMED');
    }
    ledger?.update(id,'sent',{chat:`private:${owner}`});


    const recorded=kind==='voice'?(text?`[语音] ${text}`:'[语音]')
      :kind==='image'?(text?`[图片] ${text}`:'[图片]')
      :text;
    bot.recordOutgoingText?.(`private:${owner}`,{messageId:sent.message_id,text:recorded,data:{_outreach:true,kind}});
    return {data:{ok:true,messageId:String(sent.message_id),kind,
      notice:'已经发给主人了。发完就完了，不用再反复念叨这件事，也不用等主人立刻回。'}};
   }
   case 'qq_plan':{


    const ledger=bot.intentLedger;
    if(!ledger)throw Error('INTENT_LEDGER_UNAVAILABLE');
    const op=String(args.operation||'list');
    if(!['list','hold','schedule','done','drop'].includes(op))throw Error('INTENT_OPERATION_INVALID');
    if(op==='list'){
      const brief=ledger.briefing({});


      let timing=null;
      try{ timing=selfTiming(bot.memory.store?.db,{}); }catch{ timing=null; }
      let best='';
      if(timing?.best?.length){
        const hours=timing.best.map(h=>`${String(h).padStart(2,'0')}:00`).join(' / ');
        best=timing.enough
          ?`以往你常在 ${hours} 前后做这些事（近 30 天 ${timing.samples} 条记录）。定时间时可以参考，但别把它说成规律或承诺。`
          :`以往你做过这些事的时段里，${hours} 出现过，但只有 ${timing.samples} 条记录——样本太少，不算规律，别拿它当理由。`;
      }
      return {data:{ok:true,held:brief.held.map(r=>({id:r.id,kind:r.kind,text:r.text,reason:r.reason})),
        planned:brief.planned.map(r=>({id:r.id,kind:r.kind,text:r.text,dueAt:r.dueAt,
          due:new Date(Number(r.dueAt)).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}).slice(0,16)})),
        timing:timing?{best:timing.best,hours:timing.hours.slice(0,6),samples:timing.samples,enough:timing.enough}:null,
        notice:[brief.text||'现在没有记在心里的事，也没有定好时间的事。',best].filter(Boolean).join('\n')}};
    }
    if(op==='done'||op==='drop'){
      const id=String(args.id||'').trim();
      if(!id)throw Error('INTENT_ID_REQUIRED');

      const row=ledger.get(id);
      if(!row)throw Error('INTENT_NOT_FOUND');
      ledger.setState(id,op==='done'?'done':'dropped',{reason:op==='done'?'self_done':'self_dropped'});
      return {data:{ok:true,id,state:op==='done'?'done':'dropped',
        notice:op==='done'?'已记成做完了。':'已记成你自己放掉了，不是失败。'}};
    }


    const editId=String(args.id||'').trim();
    if(editId&&(op==='hold'||op==='schedule')){
      const row=ledger.get(editId);
      if(!row)throw Error('INTENT_NOT_FOUND');
      let editDueAt=0;
      if(op==='schedule'){
        const rawEditAt=String(args.at||'').trim();
        if(!rawEditAt)throw Error('INTENT_TIME_REQUIRED');
        editDueAt=/^\d+$/.test(rawEditAt)?Number(rawEditAt):nextBeijingTime(rawEditAt);
        if(!editDueAt)throw Error('INTENT_TIME_INVALID');
        if(editDueAt<=Date.now())throw Error('INTENT_TIME_PAST');
      }
      const editKind=String(args.kind||row.kind||'other');


      const editDefer=op==='schedule'&&needsPower(editKind)&&bot.intentPower?.()==='battery';
      if(op==='hold'||editDefer){
        ledger.setState(editId,'held',{dueAt:0,reason:editDefer?'AUTONOMY_ON_BATTERY':String(args.reason||'')});
        return {data:{ok:true,id:editId,state:'held',deferred:Boolean(editDefer),updated:true,
          notice:editDefer?'现在没插电，做不了，已经记回心里了；插电后会被提起来。':'已经记回心里了。'}};
      }
      ledger.setState(editId,'planned',{dueAt:editDueAt,reason:String(args.reason||'')});
      return {data:{ok:true,id:editId,state:'planned',dueAt:editDueAt,updated:true,
        due:new Date(editDueAt).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}).slice(0,16),
        notice:'改到那个时间了，到点宿主会叫醒你自己决定做不做；做视频仍然要主人批准。'}};
    }


    const text=String(args.text||'').trim();
    const kind=String(args.kind||'other');
    const rawAt=String(args.at||'').trim();
    let dueAt=0;
    if(op==='schedule'){
      if(!rawAt)throw Error('INTENT_TIME_REQUIRED');

      dueAt=/^\d+$/.test(rawAt)?Number(rawAt):nextBeijingTime(rawAt);
      if(!dueAt)throw Error('INTENT_TIME_INVALID');
    }
    const verdict=assessIntent({text,kind,dueAt});
    if(!verdict.ok)throw Error(verdict.code);


    const powered=bot.intentPower?.()!=='battery';
    const defer=op==='schedule'&&needsPower(kind)&&!powered;
    if(op==='hold'||defer){
      const id=ledger.hold({text,kind,source:'chat',reason:defer?'AUTONOMY_ON_BATTERY':String(args.reason||'')});
      if(!id)return {data:{ok:true,deduped:true,
        notice:'这件事已经记在心里了，不用再记一遍；插电后你会被提起来。'}};
      return {data:{ok:true,id,state:'held',deferred:defer,
        notice:defer?'现在没插电，做不了，已经记在心里了；插电后会被提起来。':'已经记在心里了。'}};
    }
    const id=ledger.add({text,kind,state:'planned',dueAt,source:'chat',reason:String(args.reason||'')});
    if(!id)throw Error('INTENT_STORE_FAILED');
    return {data:{ok:true,id,state:'planned',dueAt,
      due:new Date(dueAt).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}).slice(0,16),
      notice:'时间定好了，到点宿主会叫醒你自己决定做不做；做视频仍然要主人批准。'}};
   }
   case 'qq_prepare_reply':{
    if(args.imageId&&!bot.media.find(chat,args.imageId))throw Error('IMAGE_NOT_AVAILABLE');
    if(args.pokeTarget&&!context.pokeTargets.some(x=>String(x.id||x)===args.pokeTarget))throw Error('POKE_TARGET_NOT_ALLOWED');
    if(!direct&&(args.memoryControl?.operation&&args.memoryControl.operation!=='none'))throw Error('MEMORY_CONTROL_NOT_ALLOWED');
    if(event?._mixedBatch&&(args.memoryControl?.operation&&args.memoryControl.operation!=='none'))throw Error('MEMORY_CONTROL_NOT_ALLOWED');
    return {data:{status:'prepared',notice:'提议已收取，尚未实际发出；宿主在最终答复后再次验权。'},patch:args};
   }
   default:throw Error('QQ_TOOL_UNKNOWN');
  }
 };
 let receiptsReady=false;
 return async(name,args,context,call)=>{
  if(!['qq_draw','qq_manage'].includes(name))return execute(name,args,context,call);
  const host=context._host,event=host?.event,chat=context._autonomy?.verified?'autonomous':String(call.chat),db=bot.memory.store?.db;
  if(!db)throw Error('QQ_CONTEXT_EXPIRED');
  if(context._autonomy?.verified){if(!bot.ready)throw Error('QQ_CONTEXT_EXPIRED');}
  else if(!event||host.chat!==chat||!bot.ready||host.epoch!==bot.connectionEpoch||host.contextEpoch!==(bot.group(chat).contextEpoch||0)||bot.paused(chat))throw Error('QQ_CONTEXT_EXPIRED');
  if(!receiptsReady){db.exec('CREATE TABLE IF NOT EXISTS qq_tool_receipts(id TEXT PRIMARY KEY,chat TEXT NOT NULL,actor TEXT NOT NULL,at INTEGER NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL)');
   db.prepare('DELETE FROM qq_tool_receipts WHERE at<?').run(Date.now()-30*86400000);receiptsReady=true;}
  const source=String(event.message_id||context.batchSourceIds?.join(',')||call.turnId);
  const id=createHash('sha256').update(JSON.stringify([chat,String(event.user_id),source,name,canonical(args)])).digest('hex');
  const previous=db.prepare('SELECT state,payload FROM qq_tool_receipts WHERE id=?').get(id);
  if(previous){if(previous.state==='completed')return JSON.parse(previous.payload);throw Error('TOOL_PREVIOUS_RESULT_UNCERTAIN');}
  db.prepare('INSERT INTO qq_tool_receipts VALUES(?,?,?,?,?,?)').run(id,chat,String(event.user_id),Date.now(),'pending','{}');
  try{const result=await execute(name,args,context,call);db.prepare("UPDATE qq_tool_receipts SET state='completed',payload=? WHERE id=?").run(JSON.stringify(result),id);return result;}
  catch(error){db.prepare("UPDATE qq_tool_receipts SET state='uncertain' WHERE id=?").run(id);throw error;}
 };
}
