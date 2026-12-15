import {forwardSegments} from './forwards.mjs';


function absorb(bot,chat,raws){
  let added=0;
  for(const raw of (raws||[]).slice().sort((a,b)=>Number(a.time)-Number(b.time))) {
    if(raw.message_id===undefined)continue;
    if(raw.self_id&&String(raw.self_id)!==bot.cfg.botQQ)continue;
    const self=String(raw.user_id)===bot.cfg.botQQ,role=self?'assistant':'user';
    const id=`${chat}:${raw.message_id}:${role}`;
    if(bot.memory.has(chat,id)||bot.memory.store?.setting(chat,'memory:'+raw.user_id)===false)continue;
    const segments=Array.isArray(raw.message)?raw.message:[];
    let text=segments.map(item=>item.type==='text'?String(item.data?.text||''):
      item.type==='at'?`[@${item.data?.qq}]`:item.type==='face'?`[QQ表情 id=${item.data?.id}]`:
      item.type==='image'?'[图片]':item.type==='record'?'[历史语音，未转写]':item.type==='reply'?`[引用消息 id=${item.data?.id}]`:item.type==='forward'?'[合并转发聊天记录]':'').join('');
    if(!text)text=String(raw.raw_message||'[历史非文字消息]');
    const at=Number(raw.time)>0?Number(raw.time)*1000:Date.now();
    const user=String(raw.user_id),speaker=String(raw.sender?.card||raw.sender?.nickname||user).slice(0,60);
    const record={id,role,user:self?'':user,speaker:self?(bot.cfg.persona?.name||'大肥龙'):speaker,text,at,
      replyToMessage:String(segments.find(x=>x.type==='reply')?.data?.id||''),
      addressedToOthers:segments.some(x=>x.type==='at'&&String(x.data?.qq)!==bot.cfg.botQQ),imageIds:[],backfilled:true};
    const forwards=forwardSegments({message:segments});
    if(forwards.length)record.forwarded={status:'not_expanded',resourceIds:forwards.map(s=>String(s.data?.id||'')),notice:'历史合并转发，内容尚未展开。'};
    bot.memory.add(chat,record);added++;
    if(bot.memory.store&&!self) {
      const relationship=bot.memory.store.relationship(chat,user);
      bot.memory.store.relationship(chat,user,{firstSeen:Math.min(relationship.firstSeen,at),lastSeen:Math.max(relationship.lastSeen||0,at),
        name:at>=(relationship.lastSeen||0)?speaker:relationship.name,humanMessages:relationship.humanMessages+1});
    }
  }
  return added;
}

function settle(bot,chat,added,count){
  const g=bot.group(chat);g.messages=bot.memory.recent(chat,bot.social.contextMessages,bot.social.contextTtlMinutes);
  bot.society.audit(chat,'','history_backfilled',{added,requested:count});return {added};
}


export async function backfillGroup(bot,chat,count=40) {
  chat=String(chat);
  if(!/^\d+$/.test(chat)||!bot.memory.enabled)return {added:0};
  const data=await bot.api.call('get_group_msg_history',{group_id:Number(chat),count:Math.max(1,Math.min(100,count))});
  const raws=(data?.messages||[]).filter(raw=>String(raw.group_id||chat)===chat);
  return settle(bot,chat,absorb(bot,chat,raws),count);
}


export async function backfillPrivate(bot,chat,count=20) {
  chat=String(chat);
  if(!/^private:\d{5,12}$/.test(chat)||!bot.memory.enabled)return {added:0};
  const user=chat.slice('private:'.length);
  const data=await bot.api.call('get_friend_msg_history',{user_id:Number(user),count:Math.max(1,Math.min(100,count))});
  const raws=(data?.messages||[]).filter(raw=>String(raw.user_id)===user||String(raw.user_id)===String(bot.cfg.botQQ));
  return settle(bot,chat,absorb(bot,chat,raws),count);
}


export function ingestForwarded(bot,chat,forwarded,{limit=8}={}) {
  chat=String(chat);
  if(!/^private:\d{5,12}$/.test(chat)||!bot.memory.enabled)return {added:0,skipped:0};
  const user=chat.slice('private:'.length),botQQ=String(bot.cfg.botQQ||'');
  const entries=Array.isArray(forwarded?.messages)?forwarded.messages:[];
  const existing=(bot.memory.recent?.(chat,300)||[]);
  let added=0,skipped=0;
  for(const entry of entries){
    const claimed=String(entry?.claimedUserId||'');
    if(claimed!==user&&claimed!==botQQ){skipped++;continue;}
    const text=String(entry?.text||'').trim();
    if(!text){skipped++;continue;}
    const at=Number(entry?.time)>0?Number(entry.time)*1000:Date.now();
    const role=claimed===botQQ?'assistant':'user';
    const id=`${chat}:forward:${Math.floor(at/1000)}:${role}`;
    if(bot.memory.has?.(chat,id)){skipped++;continue;}
    if(existing.some(m=>String(m.text||'').trim()===text&&Math.abs((m.at||0)-at)<=3000)){skipped++;continue;}
    const record={id,role,user:role==='user'?user:'',text,at,via:'forward',source:'forward',backfilled:true,
      speaker:String(entry?.speaker||'').slice(0,60)||(role==='assistant'?(bot.cfg.persona?.name||'她'):user),
      addressedToOthers:false,imageIds:[]};
    bot.memory.add(chat,record);
    existing.push(record);
    added++;
  }
  return {added,skipped};
}
