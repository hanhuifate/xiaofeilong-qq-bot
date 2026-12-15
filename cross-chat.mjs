import {createHash, randomUUID} from 'node:crypto';
import {outboundText, qqText} from './qq-text.mjs';


export class CrossChat {
 constructor(bot,extensions){this.bot=bot;this.extensions=extensions;}

 async call(args,context,call){
  const {event,chat}=this.extensions.owner(context,call),b=this.bot,db=this.extensions.init();
  db.exec('CREATE TABLE IF NOT EXISTS qq_cross_targets(id TEXT PRIMARY KEY,actor TEXT NOT NULL,source TEXT NOT NULL,expires INTEGER NOT NULL,data TEXT NOT NULL)');
  const actor=String(event.user_id),source=String(event.message_id);


  let groups=[];
  try{const list=await b.api.call('get_group_list');if(Array.isArray(list))groups=list;}
  catch{groups=[];}
  if(args.operation==='resolve')return this.resolve(args,{b,db,groups,actor,source});
  if(args.operation!=='send')throw Error('CROSS_OPERATION_INVALID');
  const row=db.prepare('SELECT * FROM qq_cross_targets WHERE id=?').get(String(args.targetId||''));
  if(!row||row.actor!==actor||row.source!==source||row.expires<Date.now())throw Error('CROSS_TARGET_EXPIRED');

  const request=String(event._unquotedText??(event.message||[]).filter(s=>s.type==='text').map(s=>s.data?.text||'').join('')).split('\n[引用')[0];
  if(!/去|到|给|帮我|替我|请你|发到|回复|转告|找|通知|联系|聊/.test(request))throw Error('EXPLICIT_OWNER_REQUEST_REQUIRED');
  const target=JSON.parse(row.data);


  const toPrivate=target.kind==='private'||(!target.groupId&&!!target.userId);
  const chatKey=toPrivate?`private:${target.userId}`:String(target.groupId);


  const spoken=outboundText(String(args.text??''));
  if(!spoken)throw Error('CROSS_TEXT_INTERNAL_ONLY');
  const text=qqText(spoken,b.cfg.qqLinks?.allowed||[]);
  if(!text||text.length>1000)throw Error('CROSS_TEXT_INVALID');
  if(toPrivate){

   if(b.paused(chatKey))throw Error('TARGET_PRIVATE_UNAVAILABLE');
  }else if(!groups.some(g=>String(g.group_id)===target.groupId)||b.paused(chatKey))throw Error('TARGET_GROUP_UNAVAILABLE');
  const login=await b.api.call('get_login_info');if(String(login.user_id)!==b.cfg.botQQ)throw Error('QQ_ACCOUNT_MISMATCH');
  if(toPrivate){

   const info=await this.stranger(b,target.userId);
   if(!info)throw Error('TARGET_PRIVATE_UNAVAILABLE');
   if(!target.name)target.name=String(info.remark||info.nickname||'').slice(0,40);
  }else if(target.userId)await b.api.call('get_group_member_info',{group_id:Number(target.groupId),user_id:Number(target.userId)});
  const message=[];
  if(args.replyMessageId){const original=await b.api.call('get_msg',{message_id:args.replyMessageId});
   if(toPrivate){if(original?.user_id&&String(original.user_id)!==String(target.userId))throw Error('QUOTE_TARGET_MISMATCH');}
   else if(String(original.group_id)!==target.groupId)throw Error('QUOTE_GROUP_MISMATCH');
   message.push({type:'reply',data:{id:String(args.replyMessageId)}});
  }

  if(!toPrivate&&target.userId)message.push({type:'at',data:{qq:target.userId}});
  message.push({type:'text',data:{text:(!toPrivate&&target.userId?' ':'')+text}});


  const fingerprint=createHash('sha256').update(`${chatKey}\n${target.userId}\n${args.replyMessageId||''}\n${text}`).digest('hex').slice(0,16);
  return this.extensions.once(`cross:${chat}:${source}:${fingerprint}`,async()=>{
   this.extensions.owner(context,call);
   if(b.paused(chatKey))throw Error(toPrivate?'TARGET_PRIVATE_UNAVAILABLE':'TARGET_GROUP_UNAVAILABLE');
   const delivery=b.memory.store.beginDelivery({chat:chatKey,target:toPrivate?target.userId:target.groupId,sourceId:`owner:${actor}:${source}`,kind:'cross_chat',payload:message});
   if(delivery.duplicate)throw Error('CROSS_DELIVERY_ALREADY_ATTEMPTED');
   b.memory.store.markDelivery(delivery.id,'sending');
   let sent;
   try{

    sent=toPrivate
     ?await b.api.call('send_private_msg',{user_id:Number(target.userId),message})
     :await b.api.call('send_group_msg',{group_id:Number(target.groupId),message});
    if(sent?.message_id===undefined)throw Error('CROSS_RECEIPT_MISSING');
   }
   catch(error){b.memory.store.markDelivery(delivery.id,'uncertain',{error:'CROSS_SEND_UNCERTAIN'});throw error;}
   b.memory.store.markDelivery(delivery.id,'accepted',{providerMessageId:sent.message_id});

   const g=b.group(chatKey),record={id:`${chatKey}:${sent.message_id}:assistant`,at:Date.now(),role:'assistant',speaker:b.cfg.persona?.name||'小肥龙',
    text,forUser:toPrivate?'':target.userId,origin:{type:'owner_command',actor}};
   b.memory.add(chatKey,record);

   if(!g.messages.some(m=>m.id===record.id))g.messages.push(record);
   g.sentIds.add(String(sent.message_id));g.lastReplyAt=Date.now();
   try{b.contextFor?.(chatKey);}catch{                      }
   b.memory.store.audit(chat,actor,'cross_chat_sent',{...target,kind:toPrivate?'private':'group',chatKey,messageId:String(sent.message_id),source});
   return {data:{status:'sent',...target,messageId:String(sent.message_id),text,
    notice:toPrivate?'已由QQ接口返回消息回执；目标私聊上下文已同步。':'已由QQ接口返回消息回执；目标群上下文已同步。'}};
  });
 }


 async members(b,groupId){
  try{const list=await b.api.call('get_group_member_list',{group_id:Number(groupId)});return Array.isArray(list)?list.slice(0,500):[];}catch{return [];}
 }


 async stranger(b,userId){
  try{
   const info=await b.api.call('get_stranger_info',{user_id:Number(userId)});
   return info&&info.user_id!==undefined&&info.user_id!==null?info:null;
  }catch{return null;}
 }

 async resolve(args,{b,db,groups,actor,source}){
  const query=String(args.query||'').trim(),explicit=String(args.groupId||'').trim();
  if(!query&&!explicit)throw Error('TARGET_QUERY_REQUIRED');


  const groupId=(/^\d+$/.test(explicit)?explicit:'')
   ||(query.match(/\d{5,12}/g)||[]).find(id=>groups.some(g=>String(g.group_id)===id))
   ||'';
  if(groupId){
   const group=groups.find(g=>String(g.group_id)===groupId);
   if(!group)return {data:{status:'not_found',notice:'没有这个群，或者我不在群里。'}};


   const clue=String(query||'').replace(/[0-9]/g,'').replace(/^(?:去|到|在|和|跟|进|往)/,'').trim();
   let member=null,notice='';
   if(clue&&clue!==String(group.group_name||'')){
    const matched=(await this.members(b,group.group_id)).filter(m=>String(m.user_id)===clue||[m.card,m.nickname].some(n=>n&&String(n).includes(clue)));
    if(matched.length===1)member=matched[0];
    else if(matched.length>1)notice='成员名不唯一，已锁定群但没有 @ 人。';
   }
   return this.save(db,actor,source,{groupId:String(group.group_id),groupName:group.group_name||'',
    userId:member?String(member.user_id):'',name:member?.card||member?.nickname||''},notice);
  }
  if(!query)throw Error('TARGET_QUERY_REQUIRED');


  const explicitUser=/^\d{5,12}$/.test(String(args.userId||'').trim())?String(args.userId).trim():'';
  const loose=(query.match(/(?<!\d)\d{5,12}(?!\d)/g)||[]).find(id=>!groups.some(g=>String(g.group_id)===id))||'';
  const mentionsGroup=groups.some(g=>{const name=String(g.group_name||'');return name.length>=2&&(query.includes(name)||name.includes(query));});
  const userId=explicitUser||(mentionsGroup?'':loose);
  if(userId){
   if(String(userId)===String(b.cfg.botQQ))return {data:{status:'not_found',notice:'那是我自己的号，不能当私聊目标。'}};
   const info=await this.stranger(b,userId);
   if(info){
    const name=String(info.remark||info.nickname||'').slice(0,40);
    return this.save(db,actor,source,{kind:'private',groupId:'',groupName:'',userId:String(info.user_id||userId),name},
     '这是私聊目标，只能给对方发一条消息；对方的其他对话我读不到。');
   }
   if(explicitUser)return {data:{status:'not_found',notice:'这个号我查不到人：不是好友，或者号码不对。'}};
  }
  const named=groups.filter(g=>{
   const name=String(g.group_name||'');
   return name===query||name.includes(query)||(name.length>=2&&query.includes(name));
  });
  if(named.length>20)return {data:{status:'ambiguous',notice:'可访问群较多，请主人指定群号或群名。'}};
  const targets=[];
  const push=(group,member)=>targets.push({groupId:String(group.group_id),groupName:group.group_name||'',
   userId:member?String(member.user_id):'',name:member?.card||member?.nickname||''});
  for(const group of named){
   const found=(await this.members(b,group.group_id)).filter(m=>String(m.user_id)===query||[m.card,m.nickname].some(n=>n&&String(n).includes(query)));
   if(found.length)for(const member of found)push(group,member);
   else push(group,null);
  }

  if(!targets.length)for(const group of groups){
   const found=(await this.members(b,group.group_id)).filter(m=>String(m.user_id)===query||[m.card,m.nickname].some(n=>n&&String(n).includes(query)));
   for(const member of found)push(group,member);
  }
  const unique=[...new Map(targets.map(t=>[`${t.groupId}:${t.userId}`,t])).values()];
  if(unique.length!==1)return {data:{status:unique.length?'ambiguous':'not_found',candidates:unique.slice(0,20),notice:'请核实唯一目标，不能猜群号或成员。'}};
  return this.save(db,actor,source,unique[0],'');
 }

 save(db,actor,source,target,notice=''){
  const id=randomUUID();

  const stored={kind:'group',...target};
  db.prepare('INSERT INTO qq_cross_targets VALUES(?,?,?,?,?)').run(id,actor,source,Date.now()+600000,JSON.stringify(stored));
  return {data:{status:'resolved',targetId:id,...stored,
   notice:notice||'已核实可访问的目标；只有主人当前明确要求发言时才可send。'}};
 }
}
