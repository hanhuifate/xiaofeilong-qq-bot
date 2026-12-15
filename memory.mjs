import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {BotStorage} from './storage.mjs';
import {SemanticIndex} from './memory-search.mjs';
const root = path.dirname(fileURLToPath(import.meta.url));
function snippet(text,terms,limit=1000) {
  if(text.length<=limit)return text;
  const lower=text.toLowerCase(),positions=terms.map(term=>lower.indexOf(term)).filter(x=>x>=0);
  let start=0,score=-1;
  for(const candidate of [0,...positions.map(x=>Math.max(0,x-250))]) {
    const window=lower.slice(candidate,candidate+limit),weight=terms.reduce((sum,term)=>sum+(window.includes(term)?term.length:0),0);
    if(weight>score){start=candidate;score=weight;}
  }
  return (start?'…':'')+text.slice(start,start+limit)+(start+limit<text.length?'…':'');
}
const STOP=new Set(['之前','上次','记得','什么','一下','群里','说过','这个','那个','其他','别的','私聊',
  '哪里','以前','当时','那次','提过','聊过','还记','记不','不了','是不']);
function termsOf(query) {
  const words=String(query||'').toLowerCase().match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu)||[];
  return [...new Set(words.flatMap(w=>/^[\p{Script=Han}]+$/u.test(w)&&w.length>2
    ?Array.from({length:w.length-1},(_,i)=>w.slice(i,i+2)):[w]))].filter(w=>!STOP.has(w)).slice(0,20);
}
export {termsOf as recallTerms};

function cleanText(text,limit=60) {
  return String(text||'').replace(/\[@\d+\]|@\d{5,12}/g,'@某人').replace(/\s+/g,' ').trim().slice(0,limit);
}

export function strongMatch(text,terms) {
  const body=String(text||'').toLowerCase();let hits=0;
  for(const term of terms){if(!body.includes(term))continue;if(term.length>=3)return true;hits++;}
  return hits>=2;
}

export function shouldRecall(query) {
  const text=String(query||'').replace(/\s+/g,'');
  if(!text)return false;
  if(/其他群|别的群|其他对话|别处|谁说过|群\s*\d{5,12}|\d{5,12}\s*群|私聊|私信/.test(text))return true;
  if(text.length<4)return false;


  if(/你(?:说|记|搞|弄|答)错|记错|说错|其实|已经(?:不|改|换)|改(?:口|主意)|不是(?:这样|那么|那么回事)/.test(text))return true;
  if(/上次|之前|以前|当时|那次|刚才|昨天|前天/.test(text)&&/说|聊|提|讲|发|约|答应|问|怎么|如何|后来|进展|结果|成(?:了|没)|还(?:在|要|行|是)/.test(text))return true;
  if(/记得|想不起|忘了|说过|提过|聊过|约定|答应/.test(text))return true;


  if(/(?:^|[，,、\s])([^\s，,。]{1,10})(?:说|讲|提|问|吐槽|骂|损)(?:了|过|我|你|他|她|什么|啥|的|吗)?/.test(text))return true;
  return /[?？吗呢嘛]/.test(text)&&/还|又|再/.test(text);
}


const ACCUSATION_SYNONYMS = {
  坏话: ['坏人', '臭', '骂', '损', '吐槽', '黑', '说坏', '不好'],
  骂: ['坏话', '臭', '损', '吐槽', '黑', '数落'],
  损: ['坏话', '骂', '吐槽', '黑'],
  吐槽: ['坏话', '骂', '损', '黑'],
  黑: ['坏话', '骂', '损', '吐槽'],
  说坏: ['坏话', '骂', '臭', '黑']
};

function expandAccusation(terms) {
  const out = new Set(terms);
  for (const term of terms) {
    const syn = ACCUSATION_SYNONYMS[term];
    if (syn) for (const word of syn) out.add(word);
  }
  return [...out];
}
export class ChatMemory {
  constructor(cfg, options = {}) {
    this.enabled = !!cfg.memory?.enabled; this.crossSearch = !!cfg.memory?.crossSearch;
    this.file = options.file || path.join(root, 'data', 'chat-memory.jsonl');
    this.settings = { maxRecords: 30000, retentionDays: 30, maxResults: 6, ...cfg.memory };
    this.maxTextChars=Math.max(6000,Math.min(32768,Number(cfg.maxQuestionChars)||6000));
    this.records = []; this.keys = new Set();
    if(this.enabled && (options.database || cfg.memory?.backend==='sqlite')) {
      this.store=new BotStorage(options.database || path.join(root,'data','bot.sqlite3'));
      this.store.importLegacy(this.file);
      this.store.importModeration(path.join(path.dirname(this.store.file),'moderation.sqlite3'));
      this.records=this.store.events(undefined,10000);
      this.keys=new Set(this.records.map(x=>x.id));

      this.index=cfg.memory?.embedding?.enabled?new SemanticIndex({db:this.store.db,cfg}):null;
      return;
    }
    if (this.enabled) {
      try {
        this.records = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
          try { return [JSON.parse(line)]; } catch { return []; }
        });
      } catch {                   }
      this.compact(false);
    }
  }
  compact(write = true) {
    const cutoff = Number(this.settings.retentionDays)>0 ? Date.now()-this.settings.retentionDays*86400000 : -Infinity;
    this.records = this.records.filter(x => x.at >= cutoff && typeof x.text === 'string').slice(-this.settings.maxRecords);
    this.keys = new Set(this.records.map(x => x.id));
    if (write && this.enabled && !this.store) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = this.file + '.tmp';
      fs.writeFileSync(temp, this.records.map(x => JSON.stringify(x)).join('\n') + '\n'); fs.renameSync(temp, this.file);
    }
  }
  add(chat, record) {
    if (!this.enabled) return;
    const entry = { ...record, chat: String(chat), text: String(record.text).slice(0, this.maxTextChars), at: record.at || Date.now() };
    const subject=String(entry.user||entry.forUser||'');
    if(this.store&&subject&&this.store.setting(String(chat),'memory:'+subject)===false){this.store.receipt(chat,entry.id);return;}
    if (this.keys.has(entry.id)) return;
    if(this.store && !this.store.addEvent(chat,entry))return;
    this.records.push(entry); this.keys.add(entry.id);
    if(this.store){if(this.records.length>10200){this.records.splice(0,200);this.keys=new Set(this.records.map(x=>x.id));}return;}
    fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.appendFileSync(this.file, JSON.stringify(entry) + '\n');
    if (this.settings.maxRecords>0 && this.records.length > this.settings.maxRecords + 100) this.compact();
  }
  attachImages(chat, id, imageIds) {
    if (!this.enabled || !imageIds.length) return;
    const entry = this.records.find(x => x.chat === String(chat) && x.id === id);
    if (!entry) return;
    entry.imageIds = [...new Set(imageIds)];
    if(this.store){this.store.updateEvent(chat,entry);return;}
    this.compact();
  }
  attachForward(chat,id,forwarded,imageIds=[]) {
    if(!this.enabled)return;
    const entry=this.records.find(x=>x.chat===String(chat)&&x.id===id);
    if(!entry)return;
    entry.forwarded=forwarded;entry.imageIds=[...new Set(imageIds)];
    if(this.store)this.store.updateEvent(chat,entry);else this.compact();
  }
  recent(chat, count = 60, minutes = 0) {
    if (!this.enabled) return [];
    const cutoff = Number(minutes) > 0 ? Date.now() - Number(minutes) * 60000 : -Infinity;
    const records=this.store?this.store.events(chat,count):this.records;
    return records.filter(x => x.chat === String(chat) && x.at >= cutoff).slice(-count).map(x => ({ ...x }));
  }
  searchLocal(query, chat, excludedIds = [], { vector = null } = {}) {
    if (!this.enabled) return [];
    const input=String(query).slice(0,180).toLowerCase();
    const words=input.match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu)||[];
    const terms=[...new Set(words.flatMap(w=>/^[\p{Script=Han}]+$/u.test(w)&&w.length>2
      ?Array.from({length:w.length-1},(_,i)=>w.slice(i,i+2)):[w]))]
      .filter(w=>!['之前','上次','记得','什么','一下','群里','说过','这个','那个'].includes(w));
    const excluded=new Set(excludedIds);
    if(this.store&&this.index&&vector?.length){
      const hits=this.index.events(query,{chat,excludeIds:excludedIds,limit:this.settings.maxResults,vector,
        cutoff:this.retentionCutoff()});
      if(hits.length)return hits.map(x=>({source:'当前对话',id:x.id,role:x.role,speaker:x.speaker||'',
        text:snippet(String(x.text),terms),at:new Date(x.at).toISOString(),match:x.match,similarity:x.similarity,
        ref:this.store.refFor(x.chat,x.id)}));
    }
    if(this.store)return this.store.searchEvents(terms,{chat,excludeIds:excludedIds,limit:this.settings.maxResults})
      .map(x=>({source:'当前对话',id:x.id,role:x.role,speaker:x.speaker,text:snippet(x.text,terms),
        at:new Date(x.at).toISOString(),ref:this.store.refFor(x.chat,x.id)}));
    return this.records.filter(x=>x.chat===String(chat)&&!excluded.has(x.id))
      .map(record=>({record,score:terms.reduce((sum,t)=>sum+(record.text.toLowerCase().includes(t)?t.length:0),0)}))
      .filter(x=>x.score>0).sort((a,b)=>b.score-a.score||b.record.at-a.record.at)
      .slice(0,this.settings.maxResults).map(({record:x})=>({source:'当前对话',id:x.id,role:x.role,
        speaker:x.speaker,text:snippet(x.text,terms),at:new Date(x.at).toISOString()}));
  }
  firstUserMessage(chat,user) {
    if(!this.enabled)return null;
    if(this.store)return this.store.firstUserMessage(chat,user);
    return this.records.filter(x=>x.chat===String(chat)&&x.role==='user'&&String(x.user)===String(user)&&!/:image:|:poke:/.test(x.id))
      .sort((a,b)=>a.at-b.at)[0]||null;
  }
  around(chat,messageId,radius=3) {
    if(!this.enabled)return [];
    if(this.store)return this.store.around(chat,messageId,radius);
    const records=this.records.filter(x=>x.chat===String(chat)).sort((a,b)=>a.at-b.at);
    const i=records.findIndex(x=>x.id===`${chat}:${messageId}:user`||x.id===`${chat}:${messageId}:assistant`);
    return i<0?[]:records.slice(Math.max(0,i-radius),i+radius+1);
  }
  search(query, currentChat) {
    if (!this.enabled || !this.crossSearch) return [];
    const input = String(query).slice(0, 180).toLowerCase();
    const groupMatch = /群\s*(\d{5,12})|(\d{5,12})\s*群/.exec(input);
    const targetGroup = groupMatch?.[1] || groupMatch?.[2];
    const privateIntent = !targetGroup && /私聊|私人聊天|私信|private:/.test(input);
    let targetPrivate = null;
    if (privateIntent) {
      const ids = [...new Set(input.match(/\d{5,12}/g) || [])];
      if (ids.length > 1) return [];
      if (ids.length === 1) targetPrivate = `private:${ids[0]}`;
      else {
        const matches = this.store?this.store.privateMatches(input):this.records.filter(x => x.chat.startsWith('private:') && x.role === 'user' &&
          typeof x.speaker === 'string' && x.speaker.trim().length >= 2 && input.includes(x.speaker.trim().toLowerCase()));
        const longest = Math.max(0, ...matches.map(x => x.speaker.trim().length));
        const chats = [...new Set(matches.filter(x => x.speaker.trim().length === longest).map(x => x.chat))];
        if (chats.length > 1) return [];
        targetPrivate = chats[0] || null;
        if (!targetPrivate && /(?:和|跟|与).{1,30}(?:私聊|私人聊天)/.test(input)) return [];
      }
    }
    const targetChat = targetGroup || targetPrivate;
    const words = input.match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu) || [];
    const terms = [...new Set(words.flatMap(w => /^[\p{Script=Han}]+$/u.test(w) && w.length > 2
      ? [...Array(w.length - 1)].map((_, i) => w.slice(i, i + 2)) : [w]))]
      .filter(w => !['之前', '上次', '记得', '其他', '别的', '群里', '私聊', '什么', '哪里', '说过', '一下'].includes(w));
    if (!terms.length && !targetChat) return [];
    const cutoff = Number(this.settings.retentionDays)>0 ? Date.now()-this.settings.retentionDays*86400000 : -Infinity;
    if(this.store)return this.store.searchEvents(terms,{chat:targetChat||undefined,excludeChat:currentChat,
      privateOnly:privateIntent,role:'user',cutoff,allowZero:!!targetChat,limit:this.settings.maxResults})
      .map(x=>({chat:x.chat,where:this.where(x.chat,currentChat),speaker:x.speaker,text:snippet(x.text,terms),
        at:new Date(x.at).toISOString(),ref:this.store.refFor(x.chat,x.id)}));
    return this.records.filter(x => x.chat !== String(currentChat) && (!targetChat || x.chat === targetChat) &&
        (!privateIntent || x.chat.startsWith('private:')) && x.at >= cutoff && x.role === 'user')
      .map(x => ({ record: x, score: terms.reduce((n, term) => n + (x.text.toLowerCase().includes(term) ? term.length : 0), 0) }))
      .filter(x => x.score > 0 || targetChat).sort((a, b) => b.score - a.score || b.record.at - a.record.at)
      .slice(0, this.settings.maxResults).map(({ record: x }) => ({ chat: x.chat, where: this.where(x.chat,currentChat),
        speaker: x.speaker, text: snippet(x.text,terms), at: new Date(x.at).toISOString(), ref: '' }));
  }

  where(chat,currentChat) {
    if(String(chat)===String(currentChat))return '本对话';
    return String(chat).startsWith('private:')?'其他私聊':'其他群';
  }

  personIndex({chat,users=[],names={},requester='',chats=null,query='',limit=4,recentIds=null,featured=[]}={}) {
    if(!this.enabled||!this.store)return [];
    const scope=Array.isArray(chats)?chats:null;
    const rows=this.store.speakerDigest(users,{chats:scope});
    if(!rows.length)return [];
    const hasTerms=!!termsOf(query).length,inWindow=recentIds instanceof Set?recentIds:new Set(),
      named=new Set((featured||[]).map(String));
    return rows.flatMap(row=>{

      const topical=hasTerms&&!named.has(String(row.user));
      const hit=topical?this.store.personStatements(row.user,{chats:scope,query,limit:1,cutoff:this.retentionCutoff()})[0]:null;
      const pick=[hit,row.last].find(x=>x&&!inWindow.has(String(x.id))&&String(x.text||'').trim());

      if(!pick||(topical&&!hit))return [];
      return [{name:names[row.user]||'',you:String(row.user)===String(requester),messages:row.messages,
        chats:row.chatCount,where:this.where(pick.chat,chat),at:new Date(pick.at).toISOString(),
        said:cleanText(pick.text,60),ref:this.store.refFor(pick.chat,pick.id)}];
    }).sort((a,b)=>(b.you?1:0)-(a.you?1:0)||String(b.at).localeCompare(String(a.at)))
      .slice(0,Math.max(1,limit));
  }

  open(ref,currentChat,span=4) {
    if(!this.store)return null;
    const hit=this.store.resolveRef(String(ref||'').trim());
    if(!hit)return null;
    const messageId=hit.event_id.slice(hit.chat.length+1,hit.event_id.lastIndexOf(':'));
    const rows=this.store.around(hit.chat,messageId,Math.max(1,Math.min(5,Number(span)||4)));
    if(!rows.length)return null;
    return {chat:hit.chat,where:this.where(hit.chat,currentChat),
      messages:rows.map(x=>({speaker:x.speaker||'',role:x.role,text:String(x.text).slice(0,500),
        at:new Date(x.at).toISOString(),ref:this.store.refFor(hit.chat,x.id)}))};
  }

  person(input,{chats=null,query='',currentChat,limit=6}={}) {
    if(!this.enabled||!this.store)return null;
    const scope=Array.isArray(chats)?chats:this.store.chats();
    let candidates=this.store.personCandidates(scope,input);


    if(!candidates.length){
      const aliases=this.store.aliasTargets(input,{chats:Array.isArray(chats)?chats:null});
      const direct=aliases.find(x=>x.user);
      if(direct)candidates=this.store.personCandidates(scope,direct.user);
      else{

        for(const target of aliases.filter(x=>x.name)){
          candidates=this.store.personCandidates(scope,target.name);
          if(candidates.length)break;
        }
      }
    }
    if(!candidates.length)return {status:'not_found',candidates:[]};
    const top=candidates[0],rival=candidates[1];
    if(rival&&rival.score===top.score)return {status:'ambiguous',candidates:candidates.slice(0,3).map(x=>({
      name:x.name,where:this.where(x.chat,currentChat),messages:x.messages}))};
    let rows=this.store.personStatements(top.user,{chats:scope,query,limit,cutoff:this.retentionCutoff()});


    let expanded=false;
    if(!rows.length&&query){
      const words=termsOf(query);
      const wider=expandAccusation(words);
      if(wider.length>words.length){
        rows=this.store.personStatements(top.user,{chats:scope,query:wider.join(' '),limit,cutoff:this.retentionCutoff()});
        expanded=!!rows.length;
      }
    }
    const words=String(query).toLowerCase().match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu)||[];
    return {status:'ok',person:{name:top.name,aliases:top.names.filter(n=>n!==top.name),messages:top.messages,
      chatCount:top.chats,lastAt:new Date(top.lastAt).toISOString()},
      expanded,
      statements:rows.map(x=>({where:this.where(x.chat,currentChat),text:snippet(x.text,words,200),
        at:new Date(x.at).toISOString(),ref:this.store.refFor(x.chat,x.id)}))};
  }


  oneHopExpand({ chat, chats = null, scope = null, person = '', messageId = '', bvid = '', limit = 6 } = {}) {
    if (!this.enabled || !this.store) return null;
    const allowed = scope === null ? null : (Array.isArray(scope) ? scope : null);
    const out = { people: [], participants: [], bvids: [] };


    if (person) {
      const name = String(person).slice(0, 40);
      let candidates = this.store.personCandidates(allowed === null ? this.store.chats() : allowed, name);
      let weak = [];
      if (!candidates.length) {
        const aliases = this.store.aliasTargets(name, { chats: allowed });
        const direct = aliases.find(x => x.user);
        if (direct) candidates = this.store.personCandidates(allowed === null ? this.store.chats() : allowed, direct.user);
        else {


          weak = aliases.filter(x => x.name).map(x => ({ alias: name, name: x.name }));
          for (const target of aliases.filter(x => x.name)) {
            candidates = this.store.personCandidates(allowed === null ? this.store.chats() : allowed, target.name);
            if (candidates.length) break;
          }
        }
      }
      if (candidates.length) {
        const top = candidates[0];
        const statements = this.store.personStatements(top.user, { chats: allowed, limit: Math.max(1, limit), cutoff: this.retentionCutoff() });
        out.people.push({
          name: top.name, aliases: top.names.filter(n => n !== top.name), weakAliasCandidates: weak,
          statements: statements.map(x => ({ where: this.where(x.chat, chat), text: snippet(x.text, termsOf(name), 200),
            at: new Date(x.at).toISOString(), ref: this.store.refFor(x.chat, x.id) }))
        });
      } else if (weak.length) {
        out.people.push({ name: '', aliases: [], weakAliasCandidates: weak, statements: [] });
      }
    }


    if (messageId && chat) {
      out.participants = this.store.eventParticipants(chat, messageId, { chats: allowed, limit: Math.max(1, limit) });
    }


    const bvidRows = this.store.bvidInChat({ chats: allowed === null ? (chat ? [String(chat)] : this.store.chats()) : allowed, limit: Math.max(1, limit) });
    out.bvids = bvidRows;


    if (!out.people.length && !out.participants.length && !out.bvids.length) return null;
    return out;
  }


  facts(query,{chat=undefined,chats=null,limit=10,vector=null,includeWeak=false}={}) {
    if(!this.enabled||!this.store)return [];
    if(this.index&&vector?.length)return this.index.memories(query,{chat,chats,limit,vector,cutoff:this.retentionCutoff(),includeWeak});
    if(Array.isArray(chats))return chats.flatMap(c=>this.store.memories(c,query,limit,{includeWeak})).slice(0,limit);
    return chat===undefined?[]:this.store.memories(chat,query,limit,{includeWeak});
  }


  personFacts(users,{query='',limit=4,includeWeak=false}={}) {
    if(!this.enabled||!this.store)return [];
    return this.store.personMemories(users,{query,limit,includeWeak});
  }

  refOf(chat,item) {
    if(!this.store||!item)return '';
    const ids=Array.isArray(item.sourceIds)?item.sourceIds:(()=>{
      try{const value=JSON.parse(item.sources||'[]');return Array.isArray(value)?value:[];}catch{return [];}})();
    return ids.length?this.store.refFor(String(item.chat||chat),ids[0]):'';
  }

  coverage(chats=null){return this.index?this.index.coverage({chats}):null;}
  retentionCutoff() {
    const days=Number(this.settings.retentionDays)||0;
    return days>0?Date.now()-days*86400000:0;
  }


  forget(chat, user, {names = []} = {}) {
    if (!this.enabled) return {skipped: 'disabled'};
    if(this.store){const result=this.store.forget(chat,user,{names});this.records=this.store.events(undefined,10000);this.keys=new Set(this.records.map(x=>x.id));return result;}
    this.records = this.records.filter(x => x.chat !== String(chat) || (x.user !== String(user) && x.forUser !== String(user)));
    this.compact();
    return {deleted: -1};
  }

  close(){this.store?.close();this.closed=true;}
  has(chat,id){return this.store?this.store.hasEvent(chat,id):this.keys.has(id);}
}
