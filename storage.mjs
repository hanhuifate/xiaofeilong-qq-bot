import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync, backup} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {readUsage} from './usage.mjs';
import {importanceOf, scaleImportance, scaleConfidence, statusOf} from './memory-score.mjs';
import {rerank, scoreMemory, activationOf} from './memory-rerank.mjs';

const json = value => JSON.stringify(value);
const parse = value => JSON.parse(value);

const parseLoose = value => { try { return JSON.parse(value); } catch { return null; } };


export const SCHEMA_VERSION = 9;
function recoverRestore(file) {
  const directory=path.dirname(file),journal=path.join(directory,'restore-journal.json');
  if(!fs.existsSync(journal))return;
  const info=parse(fs.readFileSync(journal,'utf8'));
  if(path.resolve(info.live)!==file)return;
  const previous=path.resolve(info.previous),relative=path.relative(path.join(directory,'backups'),previous);
  if(relative.startsWith('..')||path.isAbsolute(relative)||!path.basename(previous).startsWith('pre-restore-')||!fs.existsSync(previous))throw Error('RESTORE_RECOVERY_REQUIRES_ATTENTION');
  for(const suffix of ['-wal','-shm'])if(fs.existsSync(file+suffix))fs.unlinkSync(file+suffix);
  fs.copyFileSync(previous,file);fs.unlinkSync(journal);
}


export class BotStorage {
  constructor(file, options = {}) {
    this.file=path.resolve(file);


    this.readOnly=options.readOnly===true;
    if(this.readOnly) {
      if(!fs.existsSync(this.file))throw Error('READONLY_DATABASE_MISSING');
      this.db=new DatabaseSync(this.file,{timeout:5000,readOnly:true,allowExtension:true});

      this.fts5=!!this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='chat_events_fts'").get();
      return;
    }
    fs.mkdirSync(path.dirname(this.file),{recursive:true});
    recoverRestore(this.file);


    this.db=new DatabaseSync(this.file,{timeout:5000,allowExtension:true});
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS bot_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_events(chat TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,
        user TEXT NOT NULL,role TEXT NOT NULL,text TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(chat,id));
      CREATE INDEX IF NOT EXISTS chat_events_recent ON chat_events(chat,at);
      CREATE TABLE IF NOT EXISTS event_receipts(id TEXT PRIMARY KEY,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS learned_memories(id TEXT PRIMARY KEY,chat TEXT NOT NULL,user TEXT NOT NULL,
        kind TEXT NOT NULL,memory_key TEXT NOT NULL,text TEXT NOT NULL,importance REAL NOT NULL,
        at INTEGER NOT NULL,updated_at INTEGER NOT NULL,expires INTEGER NOT NULL,sources TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'active',
        source_kind TEXT NOT NULL DEFAULT '',visibility TEXT NOT NULL DEFAULT 'chat');
      CREATE INDEX IF NOT EXISTS learned_memories_scope ON learned_memories(chat,user,memory_key);
      CREATE TABLE IF NOT EXISTS social_feedback_evidence(id TEXT PRIMARY KEY,chat TEXT NOT NULL,user TEXT NOT NULL,
        target_id TEXT NOT NULL,source_id TEXT NOT NULL,kind TEXT NOT NULL,strength TEXT NOT NULL,
        memory_key TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,memory_id TEXT NOT NULL,
        at INTEGER NOT NULL,updated_at INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS social_feedback_scope ON social_feedback_evidence(chat,memory_key,status);
      CREATE TABLE IF NOT EXISTS memory_revisions(id TEXT PRIMARY KEY,memory_id TEXT NOT NULL,chat TEXT NOT NULL,
        action TEXT NOT NULL,before_data TEXT,after_data TEXT,sources TEXT NOT NULL,at INTEGER NOT NULL,reverted_at INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS memory_revisions_scope ON memory_revisions(chat,memory_id,at);
      CREATE TABLE IF NOT EXISTS social_relationships(chat TEXT NOT NULL,user TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(chat,user));
      CREATE TABLE IF NOT EXISTS conversation_state(chat TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_settings(scope TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(scope,key));
      CREATE TABLE IF NOT EXISTS bot_audit(id TEXT PRIMARY KEY,at INTEGER NOT NULL,chat TEXT NOT NULL,user TEXT NOT NULL,action TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS bot_audit_recent ON bot_audit(at);
      CREATE TABLE IF NOT EXISTS model_usage(id TEXT PRIMARY KEY,at INTEGER NOT NULL,chat TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,cached_tokens INTEGER NOT NULL,output_tokens INTEGER NOT NULL,cost REAL NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS model_usage_time ON model_usage(at);
      CREATE TABLE IF NOT EXISTS delivery_intents(id TEXT PRIMARY KEY,chat TEXT NOT NULL,target TEXT NOT NULL,
        source_id TEXT NOT NULL,kind TEXT NOT NULL,payload_hash TEXT NOT NULL,status TEXT NOT NULL,
        provider_message_id TEXT NOT NULL,error TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
        accepted_at INTEGER NOT NULL DEFAULT 0,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS delivery_intents_scope ON delivery_intents(chat,status,updated_at);
      CREATE INDEX IF NOT EXISTS delivery_intents_source ON delivery_intents(chat,source_id);
      CREATE TABLE IF NOT EXISTS model_reservations(id TEXT PRIMARY KEY,at INTEGER NOT NULL,tokens INTEGER NOT NULL,cost REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_refs(ref TEXT PRIMARY KEY,chat TEXT NOT NULL,event_id TEXT NOT NULL,
        at INTEGER NOT NULL,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS memory_refs_age ON memory_refs(created_at);
      CREATE INDEX IF NOT EXISTS chat_events_user_time ON chat_events(user,at);
      CREATE TABLE IF NOT EXISTS memory_extract_runs(id TEXT PRIMARY KEY,chat TEXT NOT NULL,at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,candidates INTEGER NOT NULL DEFAULT 0,accepted INTEGER NOT NULL DEFAULT 0,
        deduped INTEGER NOT NULL DEFAULT 0,rejected INTEGER NOT NULL DEFAULT 0,corrections INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'ok',error TEXT NOT NULL DEFAULT '',error_kind TEXT NOT NULL DEFAULT '',
        rejected_reasons TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS memory_extract_runs_time ON memory_extract_runs(at);
      CREATE TABLE IF NOT EXISTS memory_uses(memory_id TEXT PRIMARY KEY,uses INTEGER NOT NULL DEFAULT 0,last_used INTEGER NOT NULL DEFAULT 0,activation REAL NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS conversation_summaries(id TEXT PRIMARY KEY,chat TEXT NOT NULL,
        from_at INTEGER NOT NULL,from_rowid INTEGER NOT NULL,from_id TEXT NOT NULL,
        to_at INTEGER NOT NULL,to_rowid INTEGER NOT NULL,to_id TEXT NOT NULL,
        message_ids TEXT NOT NULL,covered INTEGER NOT NULL,data TEXT NOT NULL,
        model TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'committed',created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS conversation_summaries_scope ON conversation_summaries(chat,to_at,to_rowid);
      CREATE TABLE IF NOT EXISTS summary_cursors(chat TEXT PRIMARY KEY,
        at INTEGER NOT NULL,rowid INTEGER NOT NULL,id TEXT NOT NULL,segment_id TEXT NOT NULL,updated_at INTEGER NOT NULL,
        msg_id TEXT NOT NULL DEFAULT '',"offset" INTEGER NOT NULL DEFAULT 0,version TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS summary_tasks(chat TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'pending',
        reason TEXT NOT NULL DEFAULT '',next_at INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS summary_tasks_due ON summary_tasks(status,next_at);
      CREATE TABLE IF NOT EXISTS auto_facts_shadow(id TEXT PRIMARY KEY,chat TEXT NOT NULL,at INTEGER NOT NULL,query TEXT NOT NULL,
        memory_id TEXT NOT NULL,kind TEXT NOT NULL,similarity REAL NOT NULL,floor REAL NOT NULL,
        would_inject INTEGER NOT NULL DEFAULT 0,injected INTEGER NOT NULL DEFAULT 0,
        sticky INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS auto_facts_shadow_time ON auto_facts_shadow(at);
      CREATE TABLE IF NOT EXISTS memory_injections(chat TEXT NOT NULL,memory_id TEXT NOT NULL,
        version INTEGER NOT NULL,injected_at INTEGER NOT NULL,last_query TEXT NOT NULL DEFAULT '',PRIMARY KEY(chat,memory_id));
      CREATE INDEX IF NOT EXISTS memory_injections_chat ON memory_injections(chat,injected_at);`);
    this.fts5=false;
    try {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chat_events_fts USING fts5(
          chat UNINDEXED,id UNINDEXED,text,tokenize='trigram');
        INSERT INTO chat_events_fts(chat,id,text)
          SELECT e.chat,e.id,e.text FROM chat_events e
          WHERE NOT EXISTS(SELECT 1 FROM chat_events_fts f WHERE f.chat=e.chat AND f.id=e.id);
        CREATE TRIGGER IF NOT EXISTS chat_events_fts_insert AFTER INSERT ON chat_events BEGIN
          INSERT INTO chat_events_fts(chat,id,text) VALUES(new.chat,new.id,new.text);
        END;
        CREATE TRIGGER IF NOT EXISTS chat_events_fts_update AFTER UPDATE OF text ON chat_events BEGIN
          DELETE FROM chat_events_fts WHERE chat=old.chat AND id=old.id;
          INSERT INTO chat_events_fts(chat,id,text) VALUES(new.chat,new.id,new.text);
        END;
        CREATE TRIGGER IF NOT EXISTS chat_events_fts_delete AFTER DELETE ON chat_events BEGIN
          DELETE FROM chat_events_fts WHERE chat=old.chat AND id=old.id;
        END;`);
      this.fts5=true;
    } catch {


    }
    const version=this.meta('schema_version');
    if(version&&Number(version)>SCHEMA_VERSION)throw Error('DATABASE_VERSION_TOO_NEW');


    const columns=this.db.prepare('PRAGMA table_info(learned_memories)').all().map(x=>x.name);
    for(const [name,def] of [['confidence','REAL NOT NULL DEFAULT 0'],['status',"TEXT NOT NULL DEFAULT 'active'"],
        ['source_kind',"TEXT NOT NULL DEFAULT ''"],['visibility',"TEXT NOT NULL DEFAULT 'chat'"]]) {
      if(!columns.includes(name))this.db.exec(`ALTER TABLE learned_memories ADD COLUMN ${name} ${def}`);
    }


    const runColumns=this.db.prepare('PRAGMA table_info(memory_extract_runs)').all().map(x=>x.name);
    if(runColumns.length&&!runColumns.includes('rejected_reasons'))
      this.db.exec("ALTER TABLE memory_extract_runs ADD COLUMN rejected_reasons TEXT NOT NULL DEFAULT ''");


    const injColumns=this.db.prepare('PRAGMA table_info(memory_injections)').all().map(x=>x.name);
    if(injColumns.length&&!injColumns.includes('last_query'))
      this.db.exec("ALTER TABLE memory_injections ADD COLUMN last_query TEXT NOT NULL DEFAULT ''");


    const useColumns=this.db.prepare('PRAGMA table_info(memory_uses)').all().map(x=>x.name);
    if(useColumns.length&&!useColumns.includes('activation'))
      this.db.exec('ALTER TABLE memory_uses ADD COLUMN activation REAL NOT NULL DEFAULT 0');


    const shadowColumns=this.db.prepare('PRAGMA table_info(auto_facts_shadow)').all().map(x=>x.name);
    if(shadowColumns.length&&!shadowColumns.includes('sticky'))
      this.db.exec("ALTER TABLE auto_facts_shadow ADD COLUMN sticky INTEGER NOT NULL DEFAULT 0");


    this.db.prepare("UPDATE learned_memories SET status='weak' WHERE importance<0.05 AND status='active'").run();


    this.db.exec(`CREATE TABLE IF NOT EXISTS summary_tasks(chat TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'pending',
        reason TEXT NOT NULL DEFAULT '',next_at INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS summary_tasks_due ON summary_tasks(status,next_at);`);
    const sumColumns=this.db.prepare('PRAGMA table_info(conversation_summaries)').all().map(x=>x.name);


    if(sumColumns.length&&!sumColumns.includes('read_chars'))
      this.db.exec('ALTER TABLE conversation_summaries ADD COLUMN read_chars INTEGER NOT NULL DEFAULT 0');

    if(sumColumns.length&&!sumColumns.includes('summary_ms'))
      this.db.exec('ALTER TABLE conversation_summaries ADD COLUMN summary_ms INTEGER NOT NULL DEFAULT 0');
    if(sumColumns.length&&!sumColumns.includes('input_tokens'))
      this.db.exec('ALTER TABLE conversation_summaries ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0');
    if(sumColumns.length&&!sumColumns.includes('output_tokens'))
      this.db.exec('ALTER TABLE conversation_summaries ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0');


    const cursorColumns=this.db.prepare('PRAGMA table_info(summary_cursors)').all().map(x=>x.name);
    for(const [name,def] of [['msg_id',"TEXT NOT NULL DEFAULT ''"],['offset','INTEGER NOT NULL DEFAULT 0'],
        ['version',"TEXT NOT NULL DEFAULT ''"]]) {
      if(cursorColumns.length&&!cursorColumns.includes(name))
        this.db.exec(`ALTER TABLE summary_cursors ADD COLUMN ${name} ${def}`);
    }


    const taskColumns=this.db.prepare('PRAGMA table_info(summary_tasks)').all().map(x=>x.name);
    for(const [name,def] of [['lease_until','INTEGER NOT NULL DEFAULT 0'],['owner',"TEXT NOT NULL DEFAULT ''"],
        ['last_kind',"TEXT NOT NULL DEFAULT ''"]]) {
      if(taskColumns.length&&!taskColumns.includes(name))
        this.db.exec(`ALTER TABLE summary_tasks ADD COLUMN ${name} ${def}`);
    }
    this.#migrateBili();
    this.meta('schema_version',String(SCHEMA_VERSION));
  }


  #migrateBili() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bili_videos(
        bvid TEXT PRIMARY KEY,
        aid INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL DEFAULT '',
        duration INTEGER NOT NULL DEFAULT 0,
        pubdate INTEGER NOT NULL DEFAULT 0,
        description TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        fetched_at INTEGER NOT NULL DEFAULT 0,
        content_version TEXT NOT NULL DEFAULT '',
        visibility TEXT NOT NULL DEFAULT 'external',
        page_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        deleted_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS bili_pages(
        bvid TEXT NOT NULL, page INTEGER NOT NULL, cid INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL DEFAULT '', duration INTEGER NOT NULL DEFAULT 0,
        content_version TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(bvid,page)
      );
      CREATE TABLE IF NOT EXISTS bili_cards(
        id TEXT PRIMARY KEY, bvid TEXT NOT NULL, page INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL DEFAULT 'summary', text TEXT NOT NULL,
        importance REAL NOT NULL DEFAULT 0, confidence REAL NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL DEFAULT '', content_version TEXT NOT NULL DEFAULT '',
        visible INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE TABLE IF NOT EXISTS bili_segments(
        id TEXT PRIMARY KEY, bvid TEXT NOT NULL, cid INTEGER NOT NULL, page INTEGER NOT NULL DEFAULT 1,
        start_ms INTEGER NOT NULL DEFAULT 0, end_ms INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL,
        content_version TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE TABLE IF NOT EXISTS bili_comment_digests(
        id TEXT PRIMARY KEY, bvid TEXT NOT NULL, page INTEGER NOT NULL DEFAULT 1, text TEXT NOT NULL,
        sample_count INTEGER NOT NULL DEFAULT 0, fetched_at INTEGER NOT NULL DEFAULT 0,
        content_version TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE INDEX IF NOT EXISTS bili_cards_bvid ON bili_cards(bvid,status);
      CREATE INDEX IF NOT EXISTS bili_cards_kind ON bili_cards(kind,status);
      CREATE INDEX IF NOT EXISTS bili_segments_video ON bili_segments(bvid,cid,start_ms);
      CREATE INDEX IF NOT EXISTS bili_videos_status ON bili_videos(status,fetched_at);
    `);
    try {


      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS bili_cards_fts USING fts5(text, card_id UNINDEXED, bvid UNINDEXED, tokenize='unicode61');`);
    } catch { this.biliFts = false; }


    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bili_activity(
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL,
        chat TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
        query TEXT NOT NULL DEFAULT '', bvid TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '', ok INTEGER NOT NULL DEFAULT 0,
        result_count INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS bili_activity_at ON bili_activity(at);
      CREATE TABLE IF NOT EXISTS bili_shares(
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, bvid TEXT NOT NULL, page INTEGER NOT NULL DEFAULT 1,
        card_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending', decided_at INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS bili_shares_status ON bili_shares(status,at);
    `);
  }
  meta(key,value) {
    if(value===undefined)return this.db.prepare('SELECT value FROM bot_meta WHERE key=?').get(key)?.value;
    this.db.prepare('INSERT INTO bot_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,String(value));
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try{const value=fn();this.db.exec('COMMIT');return value;}catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  importLegacy(file) {
    if(this.meta('jsonl_imported'))return;
    let input;
    try{input=fs.readFileSync(file,'utf8');}catch(error){if(error.code==='ENOENT'){this.meta('jsonl_imported','empty');return;}throw error;}
    const rows=input.split('\n').filter(Boolean).map((line,index)=>{
      try{return parse(line);}catch{throw Error(`LEGACY_MEMORY_INVALID_LINE_${index+1}`);}
    });
    const backupFile=file+'.before-sqlite-'+Date.now()+'.bak';
    fs.copyFileSync(file,backupFile,fs.constants.COPYFILE_EXCL);
    this.transaction(()=>{
      for(const row of rows) {
        if(typeof row.chat!=='string'||typeof row.id!=='string'||typeof row.text!=='string')throw Error('LEGACY_MEMORY_INVALID_RECORD');
        if(!this.addEvent(row.chat,row))continue;
        const user=String(row.user||row.forUser||'');
        if(/^\d+$/.test(user)&&!row.id.includes(':image:')) {
          const relationship=this.relationship(row.chat,user);
          this.relationship(row.chat,user,{firstSeen:Math.min(relationship.firstSeen,row.at),lastSeen:Math.max(relationship.lastSeen||0,row.at),
            ...(row.role==='user'?{name:row.speaker,humanMessages:relationship.humanMessages+1}:{botReplies:relationship.botReplies+1})});
        }
        const state=this.state(row.chat);
        if(row.role==='user'&&!row.id.includes(':image:'))this.state(row.chat,{...state,lastHumanAt:Math.max(state.lastHumanAt||0,row.at)});
        if(row.role==='assistant')this.state(row.chat,{...state,lastBotAt:Math.max(state.lastBotAt||0,row.at)});
      }
      this.meta('jsonl_imported',json({at:Date.now(),count:rows.length,backup:path.basename(backupFile)}));
    });
  }
  addEvent(chat,record) {
    const item={...record,chat:String(chat),user:String(record.user||record.forUser||''),at:Number(record.at)||Date.now()};
    if(this.hasEvent(chat,item.id))return false;
    if(item.user&&this.setting(String(chat),'memory:'+item.user)===false){this.receipt(chat,item.id);return false;}
    const result=this.db.prepare('INSERT OR IGNORE INTO chat_events VALUES(?,?,?,?,?,?,?)')
      .run(item.chat,item.id,item.at,item.user,item.role,item.text,json(item));
    return result.changes>0;
  }
  importModeration(file) {
    if(this.meta('moderation_imported')||!fs.existsSync(file)||path.resolve(file)===this.file)return;
    this.db.exec(`CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,scope TEXT,user TEXT,payload TEXT,expires REAL,status TEXT);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,scope TEXT,payload TEXT,at REAL);
      CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,scope TEXT,user TEXT,action TEXT,result TEXT,at REAL);`);
    this.db.prepare('ATTACH DATABASE ? AS previous_moderation').run(path.resolve(file));
    try {
      this.transaction(()=>{
        const tables=new Set(this.db.prepare("SELECT name FROM previous_moderation.sqlite_master WHERE type='table'").all().map(x=>x.name));
        for(const table of ['approvals','requests','audit'])if(tables.has(table))this.db.exec(`INSERT OR IGNORE INTO main.${table} SELECT * FROM previous_moderation.${table}`);
        this.meta('moderation_imported',String(Date.now()));
      });
    }finally{this.db.exec('DETACH DATABASE previous_moderation');}
  }
  updateEvent(chat,record) {
    this.db.prepare('UPDATE chat_events SET text=?,data=? WHERE chat=? AND id=?').run(record.text,json(record),String(chat),record.id);
  }
  events(chat,count=200) {
    if(chat===undefined)return this.db.prepare('SELECT data FROM chat_events ORDER BY at DESC,rowid DESC LIMIT ?').all(Math.max(1,Math.min(100000,count))).reverse().map(x=>parse(x.data));
    return this.db.prepare('SELECT data FROM chat_events WHERE chat=? ORDER BY at DESC,rowid DESC LIMIT ?').all(String(chat),Math.max(1,Math.min(100000,count))).reverse().map(x=>parse(x.data));
  }


  eventsAfter(chat,{after=null,limit=200,inclusive=false,atLeast=null}={}) {
    const n=Math.max(1,Math.min(2000,Number(limit)||200));
    const where=[];const args=[String(chat)];


    if(after){
      where.push(inclusive?'(at>? OR (at=? AND rowid>=?))':'(at>? OR (at=? AND rowid>?))');
      args.push(after.at,after.at,after.rowid);
    }

    if(atLeast){
      where.push('(at>? OR (at=? AND rowid>=?))');
      args.push(atLeast.at,atLeast.at,atLeast.rowid);
    }
    const rows=this.db.prepare(`SELECT rowid AS rowid,data FROM chat_events WHERE chat=?${where.length?` AND ${where.join(' AND ')}`:''} ORDER BY at ASC,rowid ASC LIMIT ?`)
      .all(...args,n);
    return rows.map(r=>({...parse(r.data),rowid:r.rowid}));
  }
  summaryCursor(chat) {
    const row=this.db.prepare('SELECT at,rowid,id,segment_id,updated_at,msg_id,"offset",version FROM summary_cursors WHERE chat=?').get(String(chat));
    return row?{at:row.at,rowid:row.rowid,id:row.id,segmentId:row.segment_id,updatedAt:row.updated_at,
      messageId:row.msg_id||'', offset:Number(row.offset)||0, version:row.version||''}:null;
  }


  coverageSet(chat) {
    const rows=this.db.prepare('SELECT message_ids,data FROM conversation_summaries WHERE chat=? AND status=? ORDER BY to_at ASC,to_rowid ASC')
      .all(String(chat),'committed');
    const messages=new Map(), complete=new Set(), totals=new Map();
    let legacy=0;


    const lengthOf=(id)=>{
      const row=this.db.prepare('SELECT length(text) AS n, text FROM chat_events WHERE chat=? AND id=?').get(String(chat),String(id));
      if(!row)return null;


      return Array.from(String(row.text??'')).length;
    };
    for(const row of rows){
      let data={}; try{data=JSON.parse(row.data);}catch{continue;}


      const cov=data.coverage||null;
      if(!cov||!Array.isArray(cov.messageIds)||!cov.messageIds.length){legacy++;continue;}
      const ids=cov.messageIds;
      const partials=new Map((cov.partialRanges||[]).map(p=>[String(p.messageId),p]));
      for(const id of ids){
        const key=String(id);
        const p=partials.get(key);
        if(p){
          const list=messages.get(key)||[];
          messages.set(key,[...list,...(p.ranges||[])]);
          if(Number(p.total)>0)totals.set(key,Number(p.total));
        }else{
          const n=lengthOf(key);
          if(Number.isFinite(n)){messages.set(key,[[0,n]]);totals.set(key,n);}
          else messages.set(key,[[0,0]]);
          complete.add(key);
        }
      }
    }
    return {messages,complete,totals,segments:rows.length,legacy,coveredSegments:rows.length-legacy};
  }
  summaries(chat,limit=40) {
    return this.db.prepare('SELECT data FROM conversation_summaries WHERE chat=? AND status=? ORDER BY to_at ASC,to_rowid ASC LIMIT ?')
      .all(String(chat),'committed',Math.max(1,Math.min(500,limit))).map(r=>parse(r.data));
  }


  summarySegments(chat) {
    return this.db.prepare('SELECT data FROM conversation_summaries WHERE chat=? AND status=? ORDER BY to_at ASC,to_rowid ASC')
      .all(String(chat),'committed').map(r=>parse(r.data));
  }


  invalidateSummariesForUser(chat, user, {names=[], affectedIds=[], rewindTo=null}={}) {
    const ids=new Set((affectedIds||[]).map(String));
    const nameList=[...(names||[]),user].map(x=>String(x||'').trim()).filter(x=>x&&x.length>=1);
    const userList=[user,...(names||[])].map(x=>String(x||'').trim()).filter(Boolean);
    const rows=this.db.prepare('SELECT id,from_at,from_rowid,to_at,to_rowid,message_ids,data FROM conversation_summaries WHERE chat=? AND status=?')
      .all(String(chat),'committed');
    let earliest=null, count=0;
    const hitText=(v)=>nameList.some(n=>String(v||'').includes(n));
    for(const row of rows){
      let data={}; try{data=JSON.parse(row.data);}catch{}
      const segIds=(()=>{try{const v=JSON.parse(row.message_ids||'[]');return Array.isArray(v)?v.map(String):[];}catch{return [];}})();
      const payloadIds=[...(data.conclusions||[]),...(data.openLoops||[]),...(data.topics||[]),...(data.observations||[]),
        ...(data.selfViews||[])].flatMap(x=>(x?.sourceIds||[]).map(String));
      const bySource=payloadIds.some(id=>ids.has(id))||segIds.some(id=>ids.has(id));
      const byName=(data.topics||[]).some(t=>(t.about||[]).some(hitText))
        ||(data.openLoops||[]).some(o=>hitText(o.owner)||hitText(o.text))
        ||(data.conclusions||[]).some(c=>hitText(c.speaker)||hitText(c.text))
        ||(data.observations||[]).some(o=>hitText(o.text));
      const byUser=(data.topics||[]).some(t=>(t.about||[]).map(String).some(u=>userList.includes(u)))
        ||(data.openLoops||[]).some(o=>userList.includes(String(o.owner||'')));
      if(!(bySource||byName||byUser))continue;
      this.db.prepare('UPDATE conversation_summaries SET status=? WHERE id=?').run('invalidated',row.id);
      count++;
      const candidate={at:row.from_at,rowid:row.from_rowid};
      if(!earliest||candidate.at<earliest.at||(candidate.at===earliest.at&&candidate.rowid<earliest.rowid))
        earliest=candidate;
    }
    const target=rewindTo&&earliest
      ?(rewindTo.at<earliest.at||(rewindTo.at===earliest.at&&rewindTo.rowid<=earliest.rowid)?rewindTo:earliest)
      :(rewindTo||earliest);
    let rewound=0;
    if(target){
      const cursor=this.summaryCursor(chat);
      if(!cursor||target.at<cursor.at||(target.at===cursor.at&&target.rowid<cursor.rowid)){


        const before=this.db.prepare('SELECT at,rowid,id FROM chat_events WHERE chat=? AND (at<? OR (at=? AND rowid<?)) ORDER BY at DESC,rowid DESC LIMIT 1')
          .get(String(chat),target.at,target.at,target.rowid);
        const at=before?before.at:0, rowid=before?before.rowid:0;


        this.db.prepare(`INSERT INTO summary_cursors(chat,at,rowid,id,segment_id,updated_at,msg_id,"offset",version) VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(chat) DO UPDATE SET at=excluded.at,rowid=excluded.rowid,id=excluded.id,
          segment_id=excluded.segment_id,updated_at=excluded.updated_at,msg_id='',"offset"=0,version=''`)
          .run(String(chat),at,rowid,before?before.id:'','rewind-after-forget',Date.now(),'',0,'');
        rewound=1;
      }
    }

    return {invalidated:count, rewound, cursor:this.summaryCursor(chat)};
  }

  conversationVersion(chat) {
    const row=this.db.prepare('SELECT value FROM local_settings WHERE scope=? AND key=?').get('conv-version',String(chat));
    return row?Number(row.value)||0:0;
  }
  bumpConversationVersion(chat) {
    const next=this.conversationVersion(chat)+1;
    this.db.prepare('INSERT INTO local_settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value')
      .run('conv-version',String(chat),String(next));
    return next;
  }


  commitSummary(chat,{segment,summary,model,expectedCursor=null,expectedVersion=null,
    messageIds=null,completeMessageIds=null,readRange=null,fingerprint='',fragmentIds=null,
    durationMs=0,usage=null}={}) {
    const key=String(chat);
    const covered=Array.isArray(messageIds)?messageIds:(segment.messageIds||[]);
    const advance=segment.advanceCursor!==false&&!!segment.to;
    const now=Date.now();


    const readChars=Number(readRange?.chars);
    const summaryMs=Math.max(0,Math.round(Number(durationMs)||0));
    const inTokens=Number(usage?.input_tokens);
    const outTokens=Number(usage?.output_tokens);
    const tokIn=Number.isFinite(inTokens)?Math.max(0,Math.round(inTokens)):0;
    const tokOut=Number.isFinite(outTokens)?Math.max(0,Math.round(outTokens)):0;


    const fill=(cursor)=>{
      const c=cursor||{};
      if(Number.isFinite(Number(c.at))&&Number.isFinite(Number(c.rowid)))return {...c,at:Number(c.at),rowid:Number(c.rowid)};
      if(c.id){
        const row=this.db.prepare('SELECT at,rowid FROM chat_events WHERE chat=? AND id=?').get(key,String(c.id));
        if(row)return {at:row.at,rowid:row.rowid,id:String(c.id)};
      }
      return null;
    };
    const segFrom=fill(segment.from);
    const segTo=segment.to?fill(segment.to):null;
    if(!segFrom)return {ok:false,reason:'bad_segment_boundary',error:'from.at/rowid 缺失且无法按 id 补齐'};
    if(segment.to&&!segTo)return {ok:false,reason:'bad_segment_boundary',error:'to.at/rowid 缺失且无法按 id 补齐'};


    const fragIds=Array.isArray(fragmentIds)&&fragmentIds.length?fragmentIds:null;
    const id=fragIds?`${key}:${fragIds[0]}`:`${key}:${segFrom.at}:${segFrom.rowid}`;


    this.db.exec('BEGIN IMMEDIATE');
    try{
      const run=this.db.prepare('SELECT at,rowid,msg_id,offset FROM summary_cursors WHERE chat=?').get(key);
      const same=(a,b)=>{
        if(!a&&!b)return true;
        if(!a||!b)return false;
        if(Number(a.at)!==Number(b.at)||Number(a.rowid)!==Number(b.rowid))return false;


        const dbOffset=Number(a.off ?? a.offset)||0;
        const wantOffset=Number(b.resumeOffset ?? b.offset)||0;
        if(b.messageId && a.msg_id && String(b.messageId)!==String(a.msg_id))return false;
        return wantOffset===dbOffset||!b.messageId;
      };
      if(!same(run,expectedCursor)){this.db.exec('ROLLBACK');return {ok:false,reason:'cursor_moved'};}
      if(expectedVersion!==null){
        const row=this.db.prepare('SELECT value FROM local_settings WHERE scope=? AND key=?').get('conv-version',key);
        const current=row?Number(row.value)||0:0;
        if(Number(expectedVersion)!==current){this.db.exec('ROLLBACK');return {ok:false,reason:'conversation_changed'};}
      }

      const exists=this.db.prepare('SELECT id FROM conversation_summaries WHERE id=? AND status=?').get(id,'committed');
      if(exists){this.db.exec('COMMIT');return {ok:true,duplicate:true,id};}
      const payload=JSON.stringify({...summary,
        coverage:{...(summary?.coverage||{}),messageIds:covered,
          complete:completeMessageIds||segment.completeMessageIds||[],readRange:readRange||null,fingerprint},
        ...(fragIds?{fragmentIds:fragIds}:{})});

      const stale=this.db.prepare('SELECT id FROM conversation_summaries WHERE id=?').get(id);
      if(stale){
        this.db.prepare(`UPDATE conversation_summaries SET chat=?,from_at=?,from_rowid=?,from_id=?,to_at=?,to_rowid=?,to_id=?,
          message_ids=?,covered=?,data=?,model=?,status=?,created_at=?,read_chars=?,summary_ms=?,input_tokens=?,output_tokens=? WHERE id=?`).run(
          key,segFrom.at,segFrom.rowid,segFrom.id,
          (segTo||segFrom).at,(segTo||segFrom).rowid,(segTo||segFrom).id,
          JSON.stringify(covered),covered.length,payload,String(model||''),'committed',now,
          Number.isFinite(readChars)?readChars:0,summaryMs,tokIn,tokOut,id);
      }else{
        this.db.prepare(`INSERT INTO conversation_summaries
          (id,chat,from_at,from_rowid,from_id,to_at,to_rowid,to_id,message_ids,covered,data,model,status,created_at,
           read_chars,summary_ms,input_tokens,output_tokens)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          id,key,segFrom.at,segFrom.rowid,segFrom.id,
          (segTo||segFrom).at,(segTo||segFrom).rowid,(segTo||segFrom).id,
          JSON.stringify(covered),covered.length,payload,String(model||''),'committed',now,
          Number.isFinite(readChars)?readChars:0,summaryMs,tokIn,tokOut);
      }


      const next=segment.nextOffset||null;
      if(advance){
        this.db.prepare(`INSERT INTO summary_cursors(chat,at,rowid,id,segment_id,updated_at,msg_id,"offset",version)
          VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(chat) DO UPDATE SET at=excluded.at,rowid=excluded.rowid,id=excluded.id,
          segment_id=excluded.segment_id,updated_at=excluded.updated_at,msg_id=excluded.msg_id,
          "offset"=excluded."offset",version=excluded.version`)
          .run(key,segTo.at,segTo.rowid,segTo.id,id,now,'',0,'');
      }else if(next){


        const base=run
          ? {at:Number(run.at)||0,rowid:Number(run.rowid)||0,id:String(run.id||segFrom.id||'')}
          : {at:segFrom.at,rowid:segFrom.rowid,id:segFrom.id};
        this.db.prepare(`INSERT INTO summary_cursors(chat,at,rowid,id,segment_id,updated_at,msg_id,"offset",version)
          VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(chat) DO UPDATE SET segment_id=excluded.segment_id,updated_at=excluded.updated_at,
          msg_id=excluded.msg_id,"offset"=excluded."offset",version=excluded.version`)
          .run(key,base.at,base.rowid,base.id,id,now,String(next.messageId),Number(next.offset)||0,String(fingerprint||''));
      }
      this.db.exec('COMMIT');
      return {ok:true,id,advanced:advance,nextOffset:next};
    }catch(error){
      try{this.db.exec('ROLLBACK');}catch{}
      return {ok:false,reason:'write_failed',error:String(error.message||error)};
    }
  }


  upsertSummaryTask(chat,{status='pending',reason='',nextAt=0,attempts=null,at=Date.now(),
    leaseMs=0,owner='',lastKind=''}={}) {
    const key=String(chat);
    const prev=this.summaryTask(key);
    const now=Number(at)||Date.now();
    const next={status:String(status),reason:String(reason||'').slice(0,120),
      nextAt:Number(nextAt)||0,attempts:attempts===null?(prev?.attempts||0):Number(attempts)||0,updatedAt:now,
      leaseUntil:leaseMs?now+Number(leaseMs):0,owner:String(owner||''),lastKind:String(lastKind||'')};
    this.db.prepare(`INSERT INTO summary_tasks(chat,status,reason,next_at,attempts,updated_at,lease_until,owner,last_kind)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(chat) DO UPDATE SET status=excluded.status,reason=excluded.reason,next_at=excluded.next_at,
      attempts=excluded.attempts,updated_at=excluded.updated_at,lease_until=excluded.lease_until,
      owner=excluded.owner,last_kind=excluded.last_kind`)
      .run(key,next.status,next.reason,next.nextAt,next.attempts,next.updatedAt,next.leaseUntil,next.owner,next.lastKind);
    return next;
  }
  summaryTask(chat) {
    const row=this.db.prepare(`SELECT chat,status,reason,next_at,attempts,updated_at,lease_until,owner,last_kind
      FROM summary_tasks WHERE chat=?`).get(String(chat));
    return row?{chat:row.chat,status:row.status,reason:row.reason,nextAt:row.next_at,attempts:row.attempts,
      updatedAt:row.updated_at,leaseUntil:Number(row.lease_until)||0,owner:row.owner||'',
      lastKind:row.last_kind||''}:null;
  }


  dueSummaryTasks(now=Date.now(),limit=20) {
    const at=Number(now)||Date.now();
    return this.db.prepare(`SELECT chat,status,reason,next_at,attempts,lease_until,owner FROM summary_tasks
      WHERE (status='pending' AND next_at<=?)
         OR (status='running' AND (lease_until=0 OR lease_until<=?))
      ORDER BY next_at ASC, attempts ASC LIMIT ?`)
      .all(at,at,Math.max(1,Math.min(200,Number(limit)||20)));
  }


  claimSummaryTask(chat,{owner,leaseMs=120000,now=Date.now()}={}) {
    const key=String(chat);
    const at=Number(now)||Date.now();
    const info=this.db.prepare(`UPDATE summary_tasks SET status='running',owner=?,lease_until=?,updated_at=?
      WHERE chat=? AND (status='pending' OR (status='running' AND (lease_until=0 OR lease_until<=?)))`)
      .run(String(owner||''),at+Number(leaseMs||120000),at,key,at);
    return {ok:(info.changes||0)>0,task:this.summaryTask(key)};
  }

  renewSummaryLease(chat,{owner,leaseMs=120000,now=Date.now()}={}) {
    const info=this.db.prepare(`UPDATE summary_tasks SET lease_until=?,updated_at=?
      WHERE chat=? AND status='running' AND owner=?`)
      .run((Number(now)||Date.now())+Number(leaseMs||120000),Number(now)||Date.now(),String(chat),String(owner||''));
    return (info.changes||0)>0;
  }

  finishSummaryTask(chat,{owner,status='pending',reason='',nextAt=0,attempts=null,lastKind='',now=Date.now()}={}) {
    const key=String(chat);
    const at=Number(now)||Date.now();
    const row=this.summaryTask(key);
    if(!row||row.status!=='running'||String(row.owner)!==String(owner||''))
      return {ok:false,reason:'lease_lost'};
    this.upsertSummaryTask(key,{status,reason,nextAt,attempts,at,leaseMs:0,owner:'',lastKind});
    return {ok:true};
  }


  closeSummaryTask(chat,{reason='no-readable-range',now=Date.now()}={}) {
    const key=String(chat);
    const at=Number(now)||Date.now();
    const row=this.summaryTask(key);
    if(row&&row.status==='running'&&Number(row.leaseUntil)>at&&row.owner)
      return {ok:false,reason:'lease_held'};
    this.upsertSummaryTask(key,{status:'done',reason,nextAt:0,at,leaseMs:0,owner:'',lastKind:reason});
    return {ok:true};
  }
  clearSummaryTask(chat) {
    this.db.prepare('DELETE FROM summary_tasks WHERE chat=?').run(String(chat));
  }


  receipt(chat,id){const key=createHash('sha256').update(String(chat)+'\0'+id).digest('hex');this.db.prepare('INSERT OR IGNORE INTO event_receipts VALUES(?,?)').run(key,Date.now());}
  firstUserMessage(chat,user) {
    const row=this.db.prepare("SELECT data FROM chat_events WHERE chat=? AND user=? AND role='user' AND instr(id,':image:')=0 AND instr(id,':poke:')=0 ORDER BY at ASC,rowid ASC LIMIT 1").get(String(chat),String(user));
    return row?parse(row.data):null;
  }
  around(chat,messageId,radius=3) {
    const target=this.db.prepare('SELECT at,rowid FROM chat_events WHERE chat=? AND id IN (?,?) LIMIT 1')
      .get(String(chat),`${chat}:${messageId}:user`,`${chat}:${messageId}:assistant`);
    if(!target)return [];
    const count=Math.max(1,Math.min(5,radius));
    const before=this.db.prepare('SELECT data FROM chat_events WHERE chat=? AND (at<? OR at=? AND rowid<=?) ORDER BY at DESC,rowid DESC LIMIT ?')
      .all(String(chat),target.at,target.at,target.rowid,count+1).reverse();
    const after=this.db.prepare('SELECT data FROM chat_events WHERE chat=? AND (at>? OR at=? AND rowid>?) ORDER BY at ASC,rowid ASC LIMIT ?')
      .all(String(chat),target.at,target.at,target.rowid,count);
    return [...before,...after].map(x=>parse(x.data));
  }

  ensureRefs() {
    if(this.refsReady)return;
    this.db.exec(`CREATE TABLE IF NOT EXISTS memory_refs(ref TEXT PRIMARY KEY,chat TEXT NOT NULL,
      event_id TEXT NOT NULL,at INTEGER NOT NULL,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS memory_refs_age ON memory_refs(created_at);`);
    this.refsReady=true;
  }

  refFor(chat,eventId) {
    const chatKey=String(chat),id=String(eventId||'');
    if(!chatKey||!id)return '';
    this.ensureRefs();
    let salt=this.meta('ref_salt');
    if(!salt){salt=createHash('sha256').update(String(Date.now())+Math.random()).digest('hex').slice(0,32);this.meta('ref_salt',salt);}
    for(const size of [10,12,14,16]) {
      const ref=createHash('sha256').update(salt+'\0'+chatKey+'\0'+id).digest('hex').slice(0,size);
      const existing=this.db.prepare('SELECT chat,event_id FROM memory_refs WHERE ref=?').get(ref);
      if(existing) {
        if(existing.chat===chatKey&&existing.event_id===id)return ref;
        continue;
      }
      const at=Number(this.db.prepare('SELECT at FROM chat_events WHERE chat=? AND id=?').get(chatKey,id)?.at)||0;
      this.db.prepare('INSERT OR IGNORE INTO memory_refs VALUES(?,?,?,?,?)').run(ref,chatKey,id,at,Date.now());
      return ref;
    }
    return '';
  }
  resolveRef(ref){this.ensureRefs();return this.db.prepare('SELECT chat,event_id,at FROM memory_refs WHERE ref=?').get(String(ref||''))||null;}
  pruneRefs(days=30){
    const cutoff=Date.now()-Math.max(1,Number(days)||30)*86400000;
    return this.db.prepare('DELETE FROM memory_refs WHERE created_at<?').run(cutoff).changes;
  }

  pruneEvents(days) {
    const cutoff=Date.now()-Math.max(1,Number(days)||1)*86400000;
    return this.transaction(()=>{
      const removed=this.db.prepare('DELETE FROM chat_events WHERE at<?').run(cutoff).changes;
      this.db.prepare(`DELETE FROM memory_refs WHERE at<? OR NOT EXISTS(
        SELECT 1 FROM chat_events e WHERE e.chat=memory_refs.chat AND e.id=memory_refs.event_id)`).run(cutoff);
      return removed;
    });
  }
  chats(){return this.db.prepare('SELECT DISTINCT chat FROM chat_events ORDER BY chat').all().map(x=>x.chat);}

  personCandidates(chats,query) {
    const wanted=String(query||'').trim().toLowerCase();
    if(!wanted)return [];
    const scope=Array.isArray(chats)?`AND chat IN (${chats.map(()=>'?').join(',')})`:'';
    if(Array.isArray(chats)&&!chats.length)return [];
    const rows=this.db.prepare(`SELECT user,chat,json_extract(data,'$.speaker') AS speaker,count(*) AS n,max(at) AS lastAt
      FROM chat_events WHERE role='user' AND instr(id,':image:')=0 AND instr(id,':poke:')=0 ${scope}
      GROUP BY user,chat`).all(...(Array.isArray(chats)?chats.map(String):[]));
    const people=new Map();
    for(const row of rows) {
      const name=String(row.speaker||'').trim(),lower=name.toLowerCase();
      let score=0;
      if(String(row.user)===wanted)score=100;
      else if(lower===wanted)score=90;


      else if(lower.length>=2&&(lower.includes(wanted)||wanted.includes(lower)))score=50+Math.min(30,wanted.length);
      else if(lower.length===1&&wanted.length>1&&wanted.includes(lower))score=48;
      if(!score)continue;
      const key=String(row.user),entry=people.get(key)||{user:key,names:new Set(),chats:new Set(),messages:0,lastAt:0,score:0};
      if(name)entry.names.add(name);
      entry.chats.add(String(row.chat));entry.messages+=row.n;entry.lastAt=Math.max(entry.lastAt,row.lastAt||0);
      entry.score=Math.max(entry.score,score);
      people.set(key,entry);
    }
    return [...people.values()].map(x=>({user:x.user,name:[...x.names][0]||'',names:[...x.names].slice(0,3),
      chats:x.chats.size,messages:x.messages,lastAt:x.lastAt,score:x.score}))
      .sort((a,b)=>b.score-a.score||b.messages-a.messages);
  }
  personStatements(user,{chats,query='',limit=6,cutoff=0}={}) {
    const words=String(query).toLowerCase().match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu)||[];
    const terms=[...new Set(words.flatMap(w=>/^[\p{Script=Han}]+$/u.test(w)&&w.length>2
      ?Array.from({length:w.length-1},(_,i)=>w.slice(i,i+2)):[w]))].slice(0,20);
    return this.searchEvents(terms,{chats,user,role:'user',cutoff,limit,allowZero:!terms.length});
  }


  personMemories(users,{query='',limit=6,includeWeak=false}={}) {
    const scope=[...new Set((users||[]).map(String).filter(x=>/^\d{5,12}$/.test(x)))].slice(0,8);
    if(!scope.length)return [];
    let rows=[];
    try{
      rows=this.db.prepare(`SELECT id,chat,user,kind,memory_key,text,importance,updated_at,sources,status,source_kind,confidence
          FROM learned_memories WHERE visibility='person' AND user IN (${scope.map(()=>'?').join(',')})
          AND (expires=0 OR expires>?) ORDER BY updated_at DESC LIMIT 400`).all(...scope,Date.now());
    }catch{return [];}
    if(!rows.length)return [];
    const words=String(query).toLowerCase().match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu)||[];
    const terms=[...new Set(words.flatMap(w=>/^[\p{Script=Han}]+$/u.test(w)&&w.length>2
      ?Array.from({length:w.length-1},(_,i)=>w.slice(i,i+2)):[w]))].slice(0,20);
    const scored=[];
    for(const row of rows){
      const text=String(row.text).toLowerCase();
      const hits=terms.filter(term=>text.includes(term));
      const overlap=terms.length?hits.length/terms.length:0;
      if(terms.length&&!hits.length)continue;
      if(!includeWeak&&row.status==='weak'&&!hits.length)continue;
      scored.push({...row,sourceIds:parse(row.sources),overlap});
    }
    scored.sort((a,b)=>b.overlap-a.overlap||Number(b.importance)-Number(a.importance)||b.updated_at-a.updated_at);
    return scored.slice(0,Math.max(1,Math.min(12,Number(limit)||6)))
      .map(({overlap,...row})=>row);
  }


  aliasTargets(alias,{chats=null,limit=6}={}) {
    const wanted=String(alias||'').trim().toLowerCase();
    if(!wanted)return [];
    const scope=Array.isArray(chats)&&chats.length?`AND chat IN (${chats.map(()=>'?').join(',')})`:'';
    const scoped=Array.isArray(chats)&&chats.length?chats.map(String):[];
    const rows=this.db.prepare(`SELECT chat,user,memory_key,text FROM learned_memories
      WHERE (memory_key LIKE '%alias%' OR memory_key LIKE '%nickname%') ${scope}`).all(...scoped);
    const out=new Map();
    for(const row of rows){
      const text=String(row.text||'').toLowerCase();


      if(!text.includes(wanted))continue;

      if(/(?:他|她|我)(?:本人|自己)|自称|缩写|就是(?:他|她|我)|原名/.test(text)){
        out.set('u:'+String(row.user),{alias:alias,user:String(row.user)});
        continue;
      }


      const nameMatch = new RegExp(
        '([\\u4e00-\\u9fa5a-z0-9]{1,10}?)[“”"\'\\s]*(?:就是|是|叫|=)\\s*' +
        wanted.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).exec(text);
      if(nameMatch){
        const targetName=nameMatch[1].trim();
        if(targetName&&targetName!==wanted)out.set('n:'+targetName,{alias:alias,name:targetName});
      }
    }
    return [...out.values()].slice(0,Math.max(1,limit));
  }


  eventParticipants(chat, messageId, { chats = null, radius = 3, limit = 6 } = {}) {
    if (Array.isArray(chats) && !chats.length) return [];
    const id = String(messageId || '');
    if (!id) return [];


    const bare = id.includes(':') ? id.replace(/^[^:]+:/, '').replace(/:(?:user|assistant)$/, '') : id;
    const target = this.db.prepare('SELECT at,rowid,user FROM chat_events WHERE chat=? AND id IN (?,?) LIMIT 1')
      .get(String(chat), `${String(chat)}:${bare}:user`, `${String(chat)}:${bare}:assistant`);
    if (!target) return [];
    const scope = Array.isArray(chats) ? `AND chat IN (${chats.map(() => '?').join(',')})` : '';
    const scoped = Array.isArray(chats) ? chats.map(String) : [];
    const radius0 = Math.max(0, Math.min(10, Number(radius) || 3));
    const rows = this.db.prepare(`SELECT DISTINCT user,chat,json_extract(data,'$.speaker') AS speaker
      FROM chat_events WHERE role='user' AND instr(id,':image:')=0 AND instr(id,':poke:')=0
        AND user<>'' AND at BETWEEN ? AND ? AND chat=? ${scope}`)
      .all(Number(target.at) - radius0 * 60000, Number(target.at) + radius0 * 60000, String(chat), ...scoped);
    const speaker = String(target.user || '');
    const out = new Map();
    for (const row of rows) {
      const key = String(row.user);
      if (key === speaker) continue;
      const name = String(row.speaker || '').trim();
      const entry = out.get(key) || { user: key, name: '', where: '' };
      if (name) entry.name = name;
      if (String(row.chat) === String(chat)) entry.where = '本对话';
      else entry.where = String(row.chat).startsWith('private:') ? '其他私聊' : '其他群';
      out.set(key, entry);
    }
    return [...out.values()].slice(0, Math.max(1, limit));
  }


  bvidInChat({ chats = null, cutoff = 0, limit = 6 } = {}) {
    if (Array.isArray(chats) && !chats.length) return [];
    const scope = Array.isArray(chats) ? `AND chat IN (${chats.map(() => '?').join(',')})` : '';
    const scoped = Array.isArray(chats) ? chats.map(String) : [];
    const rows = this.db.prepare(`SELECT chat,id,text,at FROM chat_events
      WHERE text LIKE '%BV%' AND instr(text,'BV')>0 ${scope} AND at>=? ORDER BY at DESC LIMIT 200`)
      .all(...scoped, Math.max(0, Number(cutoff) || 0));
    const out = new Map();
    const re = /BV[0-9A-Za-z]{10}/g;
    for (const row of rows) {
      const text = String(row.text || '');
      let m;
      while ((m = re.exec(text)) !== null) {
        const bvid = m[0];
        const cur = out.get(bvid);
        if (cur && cur.lastAt >= row.at) continue;
        out.set(bvid, { bvid, chat: String(row.chat),
          lastAt: Number(row.at) || 0, eventId: String(row.id || '') });
      }
    }
    return [...out.values()].sort((a, b) => b.lastAt - a.lastAt).slice(0, Math.max(1, limit));
  }

  speakerDigest(users,{chats=null}={}) {
    const ids=[...new Set((users||[]).map(String).filter(Boolean))].slice(0,8);
    if(!ids.length||(Array.isArray(chats)&&!chats.length))return [];
    const scope=Array.isArray(chats)?`AND chat IN (${chats.map(()=>'?').join(',')})`:'';
    const scoped=Array.isArray(chats)?chats.map(String):[];
    const rows=this.db.prepare(`SELECT user,count(*) n,count(DISTINCT chat) c,max(at) lastAt
      FROM chat_events WHERE role='user' AND instr(id,':image:')=0 AND instr(id,':poke:')=0
        AND user IN (${ids.map(()=>'?').join(',')}) ${scope} GROUP BY user`).all(...ids,...scoped);
    const latest=this.db.prepare(`SELECT chat,id,text,at FROM chat_events
      WHERE role='user' AND user=? AND instr(id,':image:')=0 AND instr(id,':poke:')=0 ${scope}
      ORDER BY at DESC LIMIT 1`);
    return rows.map(row=>({user:String(row.user),messages:row.n,chatCount:row.c,lastAt:row.lastAt||0,
      last:latest.get(String(row.user),...scoped)||null}));
  }
  hasEvent(chat,id){const key=createHash('sha256').update(String(chat)+'\0'+id).digest('hex');return !!this.db.prepare('SELECT 1 FROM chat_events WHERE chat=? AND id=?').get(String(chat),id)||!!this.db.prepare('SELECT 1 FROM event_receipts WHERE id=?').get(key);}
  privateMatches(input) {
    return this.db.prepare("SELECT DISTINCT chat,json_extract(data,'$.speaker') AS speaker FROM chat_events WHERE chat LIKE 'private:%' AND role='user'")
      .all().filter(x=>typeof x.speaker==='string'&&x.speaker.trim().length>=2&&input.includes(x.speaker.trim().toLowerCase()));
  }
  searchEvents(terms,{chat,chats,excludeChat,privateOnly=false,excludeIds=[],role,user,limit=6,cutoff=0,allowZero=false}={}) {
    const words=terms.slice(0,40),params=[];
    const score=words.length?words.map(word=>{params.push(word,word.length);return '(CASE WHEN instr(lower(text),?)>0 THEN ? ELSE 0 END)';}).join('+'):'0';
    const conditions=['at>=?'];params.push(Math.max(0,cutoff));
    if(chat!==undefined){conditions.push('chat=?');params.push(String(chat));}
    if(Array.isArray(chats)){if(!chats.length)return [];conditions.push(`chat IN (${chats.map(()=>'?').join(',')})`);params.push(...chats.map(String));}
    if(excludeChat!==undefined){conditions.push('chat<>?');params.push(String(excludeChat));}
    if(role){conditions.push('role=?');params.push(role);}
    if(privateOnly)conditions.push("chat LIKE 'private:%'");
    if(user!==undefined&&String(user)!==''){conditions.push('user=?');params.push(String(user));}
    if(excludeIds.length){conditions.push(`id NOT IN (${excludeIds.map(()=>'?').join(',')})`);params.push(...excludeIds);}
    const ftsTerms=[...new Set(words.filter(word=>Array.from(word).length>=3))];
    if(this.fts5&&ftsTerms.length){
      const query=ftsTerms.map(word=>`"${word.replaceAll('"','""')}"`).join(' OR ');
      conditions.push('EXISTS(SELECT 1 FROM chat_events_fts f WHERE f.chat=chat_events.chat AND f.id=chat_events.id AND chat_events_fts MATCH ?)');
      params.push(query);
    }
    const sql=`SELECT data,${score} AS score FROM chat_events WHERE ${conditions.join(' AND ')}`;
    return this.db.prepare(`SELECT data FROM (${sql}) WHERE score>0 OR ? ORDER BY score DESC,json_extract(data,'$.at') DESC LIMIT ?`)
      .all(...params,allowZero?1:0,Math.min(100,limit)).map(x=>parse(x.data));
  }
  setting(scope,key,value) {
    if(value===undefined){const row=this.db.prepare('SELECT value FROM local_settings WHERE scope=? AND key=?').get(scope,key);return row?parse(row.value):undefined;}
    this.db.prepare('INSERT INTO local_settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value').run(scope,key,json(value));
    return value;
  }
  state(chat,value) {
    if(value===undefined){const row=this.db.prepare('SELECT data FROM conversation_state WHERE chat=?').get(String(chat));return row?parse(row.data):{};}
    this.db.prepare('INSERT INTO conversation_state VALUES(?,?) ON CONFLICT(chat) DO UPDATE SET data=excluded.data').run(String(chat),json(value));
    return value;
  }
  relationships(chat) {
    return this.db.prepare('SELECT user,data FROM social_relationships WHERE chat=?').all(String(chat)).map(x=>({user:x.user,...parse(x.data)}));
  }
  relationship(chat,user,update) {
    const row=this.db.prepare('SELECT data FROM social_relationships WHERE chat=? AND user=?').get(String(chat),String(user));
    const current=row?parse(row.data):{firstSeen:Date.now(),humanMessages:0,botReplies:0,sharedTopics:[],preferences:[],distanceUntil:0};
    if(!update)return current;
    const value={...current,...update};
    this.db.prepare('INSERT INTO social_relationships VALUES(?,?,?) ON CONFLICT(chat,user) DO UPDATE SET data=excluded.data').run(String(chat),String(user),json(value));
    return value;
  }

  memoryKeyOf(item){return String(item.key||item.text).trim().slice(0,160);}
  memoryIdOf(chat,user,kind,key){return createHash('sha256').update([String(chat),String(user||''),String(kind),String(key)].join('\0')).digest('hex');}
  memoryExists(id){return !!this.db.prepare('SELECT 1 FROM learned_memories WHERE id=?').get(String(id));}
  learn(chat,item) {
    const at=Date.now(),user=String(item.userId||''),key=this.memoryKeyOf(item);
    const id=this.memoryIdOf(chat,user,item.kind,key);
    const days=Number(item.expiresDays)||0;
    const expires=days>0?at+Math.min(days,3650)*86400000:0;
    const rawImportance = importanceOf(item.importance);
    const importance = scaleImportance(rawImportance);
    const confidence = scaleConfidence(item.confidence);
    const sourceKind=String(item.sourceKind||'').trim().slice(0,24);
    const visibility=String(item.visibility||'chat').trim().slice(0,24);


    const status = statusOf(item.kind, rawImportance);
    const text = String(item.text).slice(0,1200);
    this.transaction(()=>{


      const current=this.db.prepare('SELECT text,at,updated_at,expires,confidence,status,source_kind,visibility,sources FROM learned_memories WHERE id=?').get(id);
      if(current&&String(current.text)===text){
        const merged=json([...new Set([...(parse(current.sources)||[]),...(item.sourceIds||[])])]);
        this.db.prepare('UPDATE learned_memories SET sources=? WHERE id=?').run(merged,id);
        return;
      }
      if(item.kind==='correction'&&key)this.db.prepare('DELETE FROM learned_memories WHERE chat=? AND user=? AND memory_key=?').run(String(chat),user,key);
      this.db.prepare(`INSERT INTO learned_memories(id,chat,user,kind,memory_key,text,importance,at,updated_at,expires,sources,confidence,status,source_kind,visibility)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        text=excluded.text,importance=excluded.importance,updated_at=excluded.updated_at,expires=excluded.expires,
        sources=excluded.sources,confidence=excluded.confidence,status=excluded.status,
        source_kind=excluded.source_kind,visibility=excluded.visibility`)
        .run(id,String(chat),user,item.kind,key,text,importance,at,at,expires,json(item.sourceIds||[]),
          confidence,status,sourceKind,visibility);
    });
    return id;
  }
  recordFeedback(item) {
    const chat=String(item.chat),user=String(item.user||''),target=String(item.targetId||''),
      source=String(item.sourceId||''),kind=String(item.kind||''),strength=String(item.strength||''),
      key=String(item.memoryKey||'').trim().slice(0,160),text=String(item.text||'').trim().slice(0,1200);
    if(!chat||!user||!target||!source||!key||!text||!['correction','rejection','positive'].includes(kind)||
      !['weak','strong'].includes(strength))throw Error('INVALID_FEEDBACK_EVIDENCE');
    const at=Date.now(),id=createHash('sha256').update([chat,user,target,source,kind,key,text].join('\0')).digest('hex');
    this.db.prepare(`INSERT INTO social_feedback_evidence VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET strength=CASE WHEN excluded.strength='strong' THEN 'strong' ELSE strength END,
      text=excluded.text,updated_at=excluded.updated_at,data=excluded.data`)
      .run(id,chat,user,target,source,kind,strength,key,text,'candidate','',at,at,json(item));
    return id;
  }
  feedbackCandidates(chat,key,limit=20) {
    const rows=key
      ?this.db.prepare('SELECT * FROM social_feedback_evidence WHERE chat=? AND memory_key=? ORDER BY updated_at DESC LIMIT ?').all(String(chat),String(key),Math.min(100,limit))
      :this.db.prepare('SELECT * FROM social_feedback_evidence WHERE chat=? ORDER BY updated_at DESC LIMIT ?').all(String(chat),Math.min(100,limit));
    return rows.map(row=>({...row,data:parse(row.data)}));
  }
  memoryRevisions(chat,limit=50) {
    return this.db.prepare('SELECT * FROM memory_revisions WHERE chat=? ORDER BY at DESC LIMIT ?')
      .all(String(chat),Math.min(100,limit)).map(row=>({...row,
        before_data:row.before_data?parse(row.before_data):null,after_data:row.after_data?parse(row.after_data):null}));
  }
  promoteFeedback(chat,key) {
    const scope=String(chat),memoryKey=String(key),at=Date.now();
    return this.transaction(()=>{
      const candidates=this.db.prepare(`SELECT * FROM social_feedback_evidence
        WHERE chat=? AND memory_key=? AND kind='correction' AND status='candidate'
        ORDER BY updated_at DESC`).all(scope,memoryKey);
      const byText=new Map();
      for(const row of candidates){
        const text=row.text.trim();
        if(!text)continue;
        const group=byText.get(text)||{text,rows:[]};group.rows.push(row);byText.set(text,group);
      }
      const accepted=[...byText.values()].find(group=>new Set(group.rows.map(x=>x.source_id)).size>=2&&
        group.rows.some(x=>x.strength==='strong'));
      if(!accepted)return {promoted:false,evidence:candidates.length};
      const user=accepted.rows.at(-1).user;
      const previous=this.db.prepare('SELECT * FROM learned_memories WHERE chat=? AND memory_key=? ORDER BY updated_at DESC LIMIT 1')
        .get(scope,memoryKey)||null;
      const memoryId=previous?.id||createHash('sha256').update([scope,user,'correction',memoryKey].join('\0')).digest('hex');
      const sources=[...new Set(accepted.rows.map(x=>x.source_id))];
      const importance=Math.max(...accepted.rows.map(x=>x.strength==='strong'?0.9:0.6));
      this.db.prepare(`INSERT INTO learned_memories(id,chat,user,kind,memory_key,text,importance,at,updated_at,expires,sources)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        text=excluded.text,importance=excluded.importance,updated_at=excluded.updated_at,sources=excluded.sources`)
        .run(memoryId,scope,user,'correction',memoryKey,accepted.text,importance,previous?.at||at,at,0,json(sources));
      this.db.prepare('INSERT INTO memory_revisions VALUES(?,?,?,?,?,?,?,?,0)')
        .run(randomUUID(),memoryId,scope,'promote_feedback',previous?json(previous):null,
          json({text:accepted.text,importance,user,memoryKey,sources}),json(sources),at);
      for(const row of accepted.rows)this.db.prepare('UPDATE social_feedback_evidence SET status=?,memory_id=?,updated_at=? WHERE id=?')
        .run('adopted',memoryId,at,row.id);
      this.audit(scope,user,'feedback_promoted',{memoryId,memoryKey,sources,text:accepted.text});
      return {promoted:true,memoryId,memoryKey,text:accepted.text,evidence:accepted.rows.length,sources};
    });
  }
  rollbackMemory(chat,memoryId,actor='local-panel') {
    const scope=String(chat),id=String(memoryId);
    return this.transaction(()=>{
      const revision=this.db.prepare(`SELECT * FROM memory_revisions
        WHERE chat=? AND memory_id=? AND reverted_at=0 ORDER BY at DESC LIMIT 1`).get(scope,id);
      if(!revision)throw Error('MEMORY_REVISION_NOT_FOUND');
      if(revision.before_data){
        const before=parse(revision.before_data);
        this.db.prepare(`INSERT INTO learned_memories(id,chat,user,kind,memory_key,text,importance,at,updated_at,expires,sources)
          VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          user=excluded.user,kind=excluded.kind,memory_key=excluded.memory_key,text=excluded.text,
          importance=excluded.importance,at=excluded.at,updated_at=excluded.updated_at,
          expires=excluded.expires,sources=excluded.sources`)
          .run(before.id,before.chat,before.user,before.kind,before.memory_key,before.text,before.importance,
            before.at,before.updated_at,before.expires,before.sources);
      }else this.db.prepare('DELETE FROM learned_memories WHERE id=?').run(id);
      this.db.prepare('UPDATE memory_revisions SET reverted_at=? WHERE id=?').run(Date.now(),revision.id);
      this.db.prepare("UPDATE social_feedback_evidence SET status='rolled_back',updated_at=? WHERE chat=? AND memory_id=? AND status='adopted'")
        .run(Date.now(),scope,id);
      this.audit(scope,actor,'memory_rollback',{memoryId:id,revisionId:revision.id});
      return {rolledBack:true,memoryId:id,restored:!!revision.before_data};
    });
  }
  memoryLibrary({query='',offset=0,limit=100,status=''}={}) {
    const size=Math.max(1,Math.min(200,Math.floor(Number(limit)||100))),
      start=Math.max(0,Math.floor(Number(offset)||0)),term=String(query).trim().slice(0,180);
    const statusFilter=String(status).trim().slice(0,24);


    const sql=`WITH library AS (
      SELECT id,chat,user,kind,text,updated_at,sources,importance,confidence,status,source_kind FROM learned_memories WHERE expires=0 OR expires>?
      UNION ALL
      SELECT 'summary:'||chat,chat,'','summary',json_extract(data,'$.summary'),
        COALESCE(json_extract(data,'$.updatedAt'),0),COALESCE(json_extract(data,'$.summarySources'),'[]'),0,0,'active',''
      FROM conversation_state WHERE length(trim(COALESCE(json_extract(data,'$.summary'),'')))>0
    ),matched AS (SELECT * FROM library WHERE (?='' OR instr(lower(text),lower(?))>0) AND (?='' OR status=?)) `;
    const params=[Date.now(),term,term,statusFilter,statusFilter];
    const counts=this.db.prepare(sql+`SELECT COUNT(*) AS total,
      COALESCE(SUM(kind='summary'),0) AS summaryTotal,COALESCE(SUM(kind!='summary'),0) AS memoryTotal FROM matched`).get(...params);
    const items=this.db.prepare(sql+'SELECT * FROM matched ORDER BY updated_at DESC,id LIMIT ? OFFSET ?')
      .all(...params,size,start).map(row=>({...row,sourceIds:parse(row.sources)||[]}));
    return {...counts,items,offset:start,limit:size,nextOffset:start+items.length<counts.total?start+items.length:null};
  }
  memories(chat,query='',limit=12,{includeWeak=false}={}) {
    const terms=[...new Set((String(query).toLowerCase().match(/[a-z0-9_]{2,}|[\p{Script=Han}]/gu)||[]))].slice(0,100);
    const valid = includeWeak ? " AND m.status IN ('active','weak')" : " AND m.status='active'";
    const rows=this.db.prepare(`SELECT m.*,u.activation,u.last_used FROM learned_memories m
      LEFT JOIN memory_uses u ON u.memory_id=m.id
      WHERE m.chat=? AND (m.expires=0 OR m.expires>?)${valid}`).all(String(chat),Date.now());


    const overlapOf = row => terms.length
      ? terms.reduce((sum,x)=>sum+Number(row.text.toLowerCase().includes(x)),0)/terms.length : 0;
    const scored=rows.map(row=>({...row,sourceIds:parse(row.sources),
      _similarity: overlapOf(row),
      _rerank: scoreMemory({ ...row, similarity: overlapOf(row), fusion: null }) }));
    scored.sort((a,b)=>b._rerank-a._rerank||b.updated_at-a.updated_at);
    return scored.slice(0,limit).map(({_rerank,_similarity,...row})=>row);
  }


  memoryHistory(chat, key, limit = 20) {
    const scope = String(chat), memoryKey = String(key).trim().slice(0, 160);
    if (!memoryKey) return [];
    const current = this.db.prepare(
      'SELECT * FROM learned_memories WHERE chat=? AND memory_key=? ORDER BY updated_at DESC LIMIT 1')
      .get(scope, memoryKey) || null;
    const revisions = this.db.prepare(
      `SELECT * FROM memory_revisions WHERE chat=? AND memory_id=? ORDER BY at ASC LIMIT ?`)
      .all(scope, current?.id || '', Math.max(1, Math.min(100, limit)));


    const versions = [];
    for (const rev of revisions) {
      const before = rev.before_data ? parseLoose(rev.before_data) : null;
      if (before && before.text !== undefined) {


        versions.push({ at: Number(before.at) || rev.at, validUntil: rev.at,
          text: String(before.text), sources: before.sources || [], isCurrent: false });
      }
    }
    if (current) {
      versions.push({ at: current.updated_at || current.at, validUntil: 0,
        text: current.text, sources: parseLoose(current.sources) || [], isCurrent: true });
    }

    const out = [];
    for (const v of versions) {
      const prev = out[out.length - 1];
      if (prev && prev.text === v.text && !v.isCurrent) { prev.validUntil = v.validUntil; continue; }
      out.push(v);
    }

    for (let i = 0; i < out.length - 1; i++) out[i].validUntil = out[i + 1].at;
    return out;
  }


  memoryAt(chat, key, timestamp) {
    const history = this.memoryHistory(chat, key);
    const t = Number(timestamp) || 0;
    if (!history.length) return null;


    for (let i = history.length - 1; i >= 0; i--) {
      const v = history[i];
      if (v.isCurrent && t >= v.at) return v;
      if (!v.isCurrent && t >= v.at && (v.validUntil === 0 || t < v.validUntil)) return v;
    }

    return null;
  }

  forget(chat,user,{names=[]}={}) {
    const result={deleted:0,invalidated:0,rewound:0,version:0};
    this.transaction(()=>{
      const key=String(chat);
      const userNames=[...new Set((names||[]).map(String).filter(Boolean))];
      const identifiers=user
        ? this.db.prepare('SELECT id FROM chat_events WHERE chat=? AND user=?').all(key,String(user)).map(x=>x.id)
        : this.db.prepare('SELECT id FROM chat_events WHERE chat=?').all(key).map(x=>x.id);


      const byName=[];
      const affected=[...new Set([...identifiers,...byName])];
      const memories=this.db.prepare('SELECT id,user,sources FROM learned_memories WHERE chat=?').all(key);
      const deleted=new Set(affected),memoryIds=new Set();
      for(const id of affected)this.receipt(key,id);
      for(const row of memories)if((user&&row.user===String(user))||parse(row.sources).some(id=>deleted.has(id))){
        memoryIds.add(row.id);this.db.prepare('DELETE FROM learned_memories WHERE id=?').run(row.id);
      }
      if(user)this.db.prepare('DELETE FROM social_feedback_evidence WHERE chat=? AND user=?').run(key,String(user));
      else this.db.prepare('DELETE FROM social_feedback_evidence WHERE chat=?').run(key);
      for(const source of affected) {
        this.db.prepare('DELETE FROM social_feedback_evidence WHERE chat=? AND source_id=?').run(key,source);
        this.db.prepare('DELETE FROM delivery_intents WHERE chat=? AND source_id=?').run(key,source);
      }
      for(const memoryId of memoryIds)this.db.prepare('DELETE FROM memory_revisions WHERE chat=? AND memory_id=?').run(key,memoryId);

      const firstAffected=user&&affected.length
        ? this.db.prepare(`SELECT at,rowid FROM chat_events WHERE chat=? AND id IN (${affected.map(()=>'?').join(',')})
            ORDER BY at ASC,rowid ASC LIMIT 1`).get(key,...affected) || null
        : null;
      const dropped=this.invalidateSummariesForUser(key,user,{names:userNames,affectedIds:affected,
        rewindTo:user?firstAffected:{at:0,rowid:0}});
      result.invalidated=dropped.invalidated;result.rewound=dropped.rewound;
      if(user){
        this.db.prepare('DELETE FROM chat_events WHERE chat=? AND user=?').run(key,String(user));
        this.db.prepare('DELETE FROM social_relationships WHERE chat=? AND user=?').run(key,String(user));
        result.deleted=affected.length;
      }else{
        for(const table of ['chat_events','learned_memories','social_relationships','social_feedback_evidence','memory_revisions','delivery_intents'])
          this.db.prepare(`DELETE FROM ${table} WHERE chat=?`).run(key);

        this.db.prepare('DELETE FROM conversation_summaries WHERE chat=?').run(key);
        this.db.prepare('DELETE FROM summary_cursors WHERE chat=?').run(key);
        this.db.prepare('DELETE FROM summary_tasks WHERE chat=?').run(key);
        result.deleted=affected.length;
      }
      this.db.prepare('DELETE FROM conversation_state WHERE chat=?').run(key);
      result.version=this.bumpConversationVersion(key);

      const left=this.db.prepare('SELECT count(*) n FROM chat_events WHERE chat=?').get(key)?.n||0;
      if(left)this.upsertSummaryTask(key,{status:'pending',reason:'after-forget',
        nextAt:Date.now()+60000,attempts:0});
      else this.clearSummaryTask(key);
    });
    return result;
  }
  audit(chat,user,action,data={}) {
    this.db.prepare('INSERT INTO bot_audit VALUES(?,?,?,?,?,?)').run(randomUUID(),Date.now(),String(chat||''),String(user||''),action,json(data));
  }

  recordExtractRun(run) {
    const reasons = run.rejectedReasons && typeof run.rejectedReasons === 'object' ? run.rejectedReasons : {};
    this.db.prepare(`INSERT INTO memory_extract_runs(id,chat,at,duration_ms,candidates,accepted,deduped,rejected,corrections,status,error,error_kind,rejected_reasons)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(),String(run.chat||''),Number(run.at)||Date.now(),Number(run.durationMs)||0,
        Number(run.candidates)||0,Number(run.accepted)||0,Number(run.deduped)||0,Number(run.rejected)||0,
        Number(run.corrections)||0,String(run.status||'ok'),String(run.error||'').slice(0,180),String(run.errorKind||''),
        Object.keys(reasons).length ? json(reasons).slice(0,600) : '');
  }
  extractRuns(limit=50) {
    return this.db.prepare('SELECT * FROM memory_extract_runs ORDER BY at DESC LIMIT ?')
      .all(Math.max(1,Math.min(200,Number(limit)||50)))
      .map(row => ({ ...row, rejectedReasons: parseLoose(row.rejected_reasons || '') || {} }));
  }

  extractMetrics(since=0) {
    const rows=this.db.prepare(`SELECT COUNT(*) n,
        SUM(status='ok') ok, SUM(status='invalid_json') invalid, SUM(status='error') errors,
        COALESCE(SUM(candidates),0) candidates, COALESCE(SUM(accepted),0) accepted,
        COALESCE(SUM(deduped),0) deduped, COALESCE(SUM(rejected),0) rejected,
        COALESCE(SUM(corrections),0) corrections,
        COALESCE(AVG(duration_ms),0) avgMs
      FROM memory_extract_runs WHERE at>=?`).get(Number(since)||0);
    const byKind=this.db.prepare(`SELECT error_kind,COUNT(*) n FROM memory_extract_runs
      WHERE at>=? AND error_kind!='' GROUP BY error_kind ORDER BY n DESC`).all(Number(since)||0);

    const reasonRows=this.db.prepare(`SELECT rejected_reasons FROM memory_extract_runs
      WHERE at>=? AND rejected_reasons!=''`).all(Number(since)||0);
    const reasons={};
    for(const row of reasonRows) {
      const parsed=parseLoose(row.rejected_reasons);
      if(!parsed||typeof parsed!=='object')continue;
      for(const [reason,count] of Object.entries(parsed))reasons[reason]=(reasons[reason]||0)+(Number(count)||0);
    }
    const byReason=Object.entries(reasons).sort((a,b)=>b[1]-a[1]).map(([reason,n])=>({reason,n}));
    return { ...rows, byErrorKind: byKind, byRejectReason: byReason };
  }


  recordMemoryUse(ids) {
    const list=[...new Set((ids||[]).map(String).filter(Boolean))];
    if(!list.length)return 0;
    const at=Date.now();
    const eligible=this.db.prepare("SELECT 1 FROM learned_memories WHERE id=? AND status='active' AND (expires=0 OR expires>?)");
    const existing=list.filter(id=>eligible.get(id,at));
    if(!existing.length)return 0;
    const stmt=this.db.prepare(`INSERT INTO memory_uses(memory_id,uses,last_used,activation) VALUES(?,1,?,?)
      ON CONFLICT(memory_id) DO UPDATE SET uses=uses+1,last_used=excluded.last_used,
      activation=excluded.activation`);
    this.transaction(()=>{for(const id of existing){
      const base=activationOf(this.recallActivation(id),{now:at});
      stmt.run(id,at,Math.min(0.99,base+0.2*(1-base)));
    }});
    return existing.length;
  }

  recallActivation(memoryId) {
    const row=this.db.prepare('SELECT uses,last_used,activation FROM memory_uses WHERE memory_id=?').get(String(memoryId||''));
    if(!row)return null;
    return { uses:Number(row.uses)||0, lastUsed:Number(row.last_used)||0, activation:Number(row.activation)||0 };
  }
  memoryUses(limit=100) {
    return this.db.prepare('SELECT * FROM memory_uses ORDER BY uses DESC,last_used DESC LIMIT ?')
      .all(Math.max(1,Math.min(500,Number(limit)||100)));
  }

  recordAutoFactsShadow(rows) {
    const stmt=this.db.prepare(`INSERT INTO auto_facts_shadow(id,chat,at,query,memory_id,kind,similarity,floor,would_inject,injected,sticky)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    for(const r of (rows||[]))stmt.run(randomUUID(),String(r.chat||''),Number(r.at)||Date.now(),
      String(r.query||'').slice(0,180),String(r.memoryId||''),String(r.kind||''),
      Number(r.similarity)||0,Number(r.floor)||0,r.wouldInject?1:0,r.injected?1:0,r.sticky?1:0);
  }
  autoFactsShadow(since=0) {
    const rows=this.db.prepare(`SELECT COUNT(*) n, SUM(would_inject) would, SUM(injected) injected, SUM(sticky) sticky
      FROM auto_facts_shadow WHERE at>=?`).get(Number(since)||0);
    const bySimilarity=this.db.prepare(`SELECT
        SUM(similarity>=0.7) s70, SUM(similarity>=0.62 AND similarity<0.7) s62,
        SUM(similarity>=0.5 AND similarity<0.62) s50, SUM(similarity<0.5) sLow
      FROM auto_facts_shadow WHERE at>=? AND would_inject=1`).get(Number(since)||0);
    return { ...rows, injectedBySimilarity: bySimilarity };
  }


  recordMemoryInjection(chat, items, { query = '' } = {}) {
    const at = Date.now();
    const q = String(query || '').slice(0, 200);
    const stmt = this.db.prepare(`INSERT INTO memory_injections(chat,memory_id,version,injected_at,last_query)
        VALUES(?,?,?,?,?) ON CONFLICT(chat,memory_id) DO UPDATE SET version=excluded.version,injected_at=excluded.injected_at,last_query=excluded.last_query`);
    let n = 0;
    for (const item of (items || [])) {
      const id = String(item?.id || item?.memory_id || '');
      const version = Number(item?.version || item?.updated_at) || 0;
      if (!id || !version) continue;
      stmt.run(String(chat), id, version, at, q); n++;
    }
    return n;
  }

  injectedMemoryVersions(chat) {
    const rows = this.db.prepare('SELECT memory_id,version FROM memory_injections WHERE chat=?').all(String(chat));
    return new Map(rows.map(r => [r.memory_id, Number(r.version)]));
  }


  memoryActivation(chat, memoryId) {
    const row = this.db.prepare('SELECT memory_id,version,injected_at,last_query FROM memory_injections WHERE chat=? AND memory_id=?')
      .get(String(chat), String(memoryId || ''));
    if (!row) return null;
    return { memoryId: row.memory_id, version: Number(row.version), injectedAt: Number(row.injected_at), lastQuery: String(row.last_query || '') };
  }

  clearMemoryInjections(chat) {
    return this.db.prepare('DELETE FROM memory_injections WHERE chat=?').run(String(chat)).changes;
  }


  memoryGrowth(days = 14) {
    const span = Math.max(1, Math.min(90, Number(days) || 14));
    const since = Date.now() - span * 86400000;
    return this.db.prepare(`SELECT date(at/1000,'unixepoch','localtime') AS d,COUNT(*) AS n,
        COALESCE(SUM(status='active'),0) AS active,COALESCE(SUM(status='weak'),0) AS weak
      FROM learned_memories WHERE at>=? GROUP BY d ORDER BY d`).all(since)
      .map(row => ({ date: row.d, added: Number(row.n) || 0, active: Number(row.active) || 0, weak: Number(row.weak) || 0 }));
  }


  memoryAcceptanceReport({ since = 0, growthDays = 14 } = {}) {
    const at = Number(since) || 0;
    const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
    const num = value => Number(value) || 0;

    const raw = safe(() => this.extractMetrics(at), {}) || {};
    const extract = {
      runs: num(raw.n), ok: num(raw.ok), invalidJson: num(raw.invalid), errors: num(raw.errors),
      candidates: num(raw.candidates), accepted: num(raw.accepted), deduped: num(raw.deduped),
      rejected: num(raw.rejected), corrections: num(raw.corrections), avgMs: Math.round(num(raw.avgMs)),
      byErrorKind: Array.isArray(raw.byErrorKind) ? raw.byErrorKind : [],
      byRejectReason: Array.isArray(raw.byRejectReason) ? raw.byRejectReason : []
    };
    extract.acceptanceRate = extract.candidates ? Number((extract.accepted / extract.candidates).toFixed(3)) : null;
    extract.successRate = extract.runs ? Number((extract.ok / extract.runs).toFixed(3)) : null;

    const usesRows = safe(() => this.memoryUses(20), []) || [];
    const uses = {
      distinct: num(safe(() => this.db.prepare('SELECT COUNT(*) n FROM memory_uses').get()?.n, 0)),
      hits: usesRows.reduce((sum, row) => sum + num(row.uses), 0),
      top: usesRows.slice(0, 10).map(row => ({ memoryId: row.memory_id, uses: num(row.uses), lastUsed: num(row.last_used) }))
    };

    const shadowRaw = safe(() => this.autoFactsShadow(at), {}) || {};
    const buckets = shadowRaw.injectedBySimilarity || {};
    const shadow = {
      samples: num(shadowRaw.n), wouldInject: num(shadowRaw.would), injected: num(shadowRaw.injected),
      similarity: { gte070: num(buckets.s70), between062: num(buckets.s62), between050: num(buckets.s50), under050: num(buckets.sLow) }
    };

    const totals = safe(() => this.db.prepare(`SELECT COUNT(*) AS n,COALESCE(SUM(status='active'),0) AS active,
        COALESCE(SUM(status='weak'),0) AS weak FROM learned_memories`).get(), {}) || {};

    return {
      since: at, growthDays: Math.max(1, Math.min(90, Number(growthDays) || 14)),
      totals: { memories: num(totals.n), active: num(totals.active), weak: num(totals.weak) },
      extract, recentRuns: safe(() => this.extractRuns(10), []) || [], uses, shadow,
      growth: safe(() => this.memoryGrowth(growthDays), []) || [],
      notes: {
        memoryUses: '统计「检索命中」与「上下文注入」次数，不代表模型据此作答的次数。',
        shadow: 'autoFacts 关闭时影子只计算候选并记录相似度与门槛，不注入上下文。',
        growth: 'growth 只统计新建记忆；为 0 表示该窗口内抽取没有产出可入库的事实。',
        extract: 'runs=0 时说明后台抽取还没有成功跑过一轮，不能当作「记忆系统正常」。',
        rejectReasons: '拒绝原因取自写入校验：no_user_provenance=模型给的 sourceIds 对不上真实消息 id；speaker_mismatch=userId 不是该消息的发言人；opt_out=该成员已要求不记忆；sensitive_text/external_no_link 为隐私与来源规则。'
      }
    };
  }
  beginDelivery({chat,target,sourceId,kind,payload}) {
    const at=Date.now(),payloadText=json(payload),payloadHash=createHash('sha256').update(payloadText).digest('hex'),
      id=createHash('sha256').update([chat,target,sourceId,kind,payloadHash].join('\0')).digest('hex');
    const existing=this.db.prepare('SELECT * FROM delivery_intents WHERE id=?').get(id);
    if(existing)return {...existing,data:parse(existing.data),duplicate:true};
    this.db.prepare(`INSERT INTO delivery_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?)`)
      .run(id,String(chat),String(target),String(sourceId),String(kind),payloadHash,'prepared','','',at,at,payloadText);
    return {id,chat:String(chat),target:String(target),source_id:String(sourceId),kind:String(kind),payload_hash:payloadHash,
      status:'prepared',provider_message_id:'',error:'',created_at:at,updated_at:at,accepted_at:0,data:payload,duplicate:false};
  }
  markDelivery(id,status,{providerMessageId='',error=''}={}) {
    if(!['sending','accepted','uncertain','failed'].includes(status))throw Error('INVALID_DELIVERY_STATUS');
    const at=Date.now();
    this.db.prepare(`UPDATE delivery_intents SET status=?,provider_message_id=?,error=?,updated_at=?,
      accepted_at=CASE WHEN ?='accepted' THEN ? ELSE accepted_at END WHERE id=?`)
      .run(status,String(providerMessageId||''),String(error||'').slice(0,500),at,status,at,String(id));
    return this.deliveryIntent(id);
  }
  deliveryIntent(id) {
    const row=this.db.prepare('SELECT * FROM delivery_intents WHERE id=?').get(String(id));
    return row?{...row,data:parse(row.data)}:null;
  }
  deliveryIntents(chat,limit=50) {
    return this.db.prepare('SELECT * FROM delivery_intents WHERE chat=? ORDER BY updated_at DESC LIMIT ?')
      .all(String(chat),Math.min(200,limit)).map(row=>({...row,data:parse(row.data)}));
  }
  attemptedDeliverySource(chat,sourceId) {
    return !!this.db.prepare("SELECT 1 FROM delivery_intents WHERE chat=? AND source_id=? AND status IN ('sending','accepted','uncertain') LIMIT 1")
      .get(String(chat),String(sourceId));
  }
  usageSummary(options={}) { return readUsage(this.db,options); }
  totals(since=Date.now()-86400000,{cachedWeight=1}={}) {
    const weight=Number.isFinite(Number(cachedWeight))&&Number(cachedWeight)>=0?Number(cachedWeight):1;
    const actual=this.db.prepare(`SELECT COALESCE(SUM(input_tokens+output_tokens),0) AS rawTokens,
      COALESCE(SUM(input_tokens-cached_tokens+cached_tokens*?+output_tokens),0) AS tokens,
      COALESCE(SUM(cost),0) AS cost,COUNT(*) AS calls,
      COALESCE(SUM(CASE WHEN json_extract(data,'$.estimated') THEN 1 ELSE 0 END),0) AS estimatedCalls
      FROM model_usage WHERE at>=?`).get(weight,since);
    const reserved=this.db.prepare('SELECT COALESCE(SUM(tokens),0) AS tokens,COALESCE(SUM(cost),0) AS cost FROM model_reservations WHERE at>=?').get(since);
    return {...actual,reservedTokens:reserved.tokens,reservedCost:reserved.cost,cachedWeight:weight};
  }
  recoverReservations() {
    this.transaction(()=>{
      const rows=this.db.prepare('SELECT * FROM model_reservations').all();
      for(const row of rows)this.db.prepare('INSERT OR IGNORE INTO model_usage VALUES(?,?,?,?,?,?,?,?)')
        .run(row.id,row.at,'recovered',row.tokens,0,0,row.cost,json({estimated:true,reason:'interrupted_turn'}));
      this.db.exec('DELETE FROM model_reservations');
    });
  }
  reserve(tokens,cost,limits) {
    return this.transaction(()=>{
      const weight=Number(limits?.cachedWeight);
      const cachedWeight=Number.isFinite(weight)&&weight>=0?weight:1;
      const hour=this.totals(Date.now()-3600000,{cachedWeight}),day=this.totals(undefined,{cachedWeight});
      if(limits.maxHourlyTokens>0&&hour.tokens+hour.reservedTokens+tokens>limits.maxHourlyTokens)throw Error('HOURLY_TOKEN_BUDGET');
      if(limits.maxDailyTokens>0&&day.tokens+day.reservedTokens+tokens>limits.maxDailyTokens)throw Error('DAILY_TOKEN_BUDGET');
      if(limits.maxDailyCost>0&&day.cost+day.reservedCost+cost>limits.maxDailyCost)throw Error('DAILY_COST_BUDGET');
      const id=randomUUID();this.db.prepare('INSERT INTO model_reservations VALUES(?,?,?,?)').run(id,Date.now(),tokens,cost);return id;
    });
  }
  settle(id,chat,usage,cost,details={}) {
    this.transaction(()=>{
      const pending=this.db.prepare('SELECT * FROM model_reservations WHERE id=?').get(id);
      const measured=usage&&Number.isFinite(usage.input_tokens)&&Number.isFinite(usage.output_tokens);
      if(!pending)return;
      this.db.prepare('INSERT INTO model_usage VALUES(?,?,?,?,?,?,?,?)').run(id,Date.now(),String(chat),
        measured?usage.input_tokens:pending.tokens,measured?(usage.cached_input_tokens||0):0,measured?usage.output_tokens:0,
        measured?cost:pending.cost,json({...details,estimated:!measured}));
      this.db.prepare('DELETE FROM model_reservations WHERE id=?').run(id);
    });
  }


  recordUsage({id=null,chat='',usage=null,cost=0,details={}}={}) {
    const measured=usage&&Number.isFinite(usage.input_tokens)&&Number.isFinite(usage.output_tokens);
    if(!measured)return {ok:false,reason:'usage-unknown'};
    const key=id||randomUUID();
    this.db.prepare('INSERT OR IGNORE INTO model_usage VALUES(?,?,?,?,?,?,?,?)').run(key,Date.now(),String(chat),
      Math.max(0,Math.round(usage.input_tokens)),Math.max(0,Math.round(usage.cached_input_tokens||0)),
      Math.max(0,Math.round(usage.output_tokens)),Number(cost)||0,
      json({...details,estimated:false}));
    return {ok:true,id:key};
  }

  usageByRoute(route,since=0) {
    return this.db.prepare(`SELECT COUNT(*) AS calls,COALESCE(SUM(input_tokens+output_tokens),0) AS tokens
      FROM model_usage WHERE at>=? AND json_extract(data,'$.route')=?`).get(Number(since)||0,String(route||''));
  }
  decisions(chat,limit=50) {
    return this.db.prepare('SELECT at,user,action,data FROM bot_audit WHERE chat=? ORDER BY at DESC LIMIT ?').all(String(chat),Math.min(200,limit)).map(x=>({...x,data:parse(x.data)}));
  }
  stats() {
    const count=table=>this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

    const media=(()=>{try{return this.db.prepare("SELECT COUNT(*) AS items,COUNT(DISTINCT hash) AS uniq,"+
      "COALESCE(SUM(CASE WHEN file_state='pruned' THEN 1 ELSE 0 END),0) AS pruned FROM media_items").get();}
      catch{return {items:0,uniq:0,pruned:0};}})();
    return {backend:'sqlite',events:count('chat_events'),memories:count('learned_memories'),
      feedbackEvidence:count('social_feedback_evidence'),revisions:count('memory_revisions'),
      deliveryIntents:count('delivery_intents'),
      uncertainDeliveries:this.db.prepare("SELECT COUNT(*) n FROM delivery_intents WHERE status='uncertain'").get().n,
      relationships:count('social_relationships'),refs:count('memory_refs'),
      mediaItems:Number(media.items)||0,mediaUnique:Number(media.uniq)||0,mediaPruned:Number(media.pruned)||0,
      dbBytes:fs.existsSync(this.file)?fs.statSync(this.file).size:0,
      oldestEventAt:Number(this.db.prepare('SELECT MIN(at) AS t FROM chat_events').get()?.t)||0,


      schemaVersion:Number(this.meta('schema_version'))||4,fts5:this.fts5};
  }


  async backup(directory=path.join(path.dirname(this.file),'backups'), { keep = 7 } = {}) {
    fs.mkdirSync(directory,{recursive:true});
    const target=path.join(directory,'bot-'+new Date().toISOString().replace(/[:.]/g,'-')+'.sqlite3');
    await backup(this.db,target);
    this.meta('last_backup',json({at:Date.now(),file:target}));


    try { this.writeBackupManifest(directory); } catch {}

    const keepN=Math.max(1,Math.min(365,Number(keep)||7));
    const files=fs.readdirSync(directory).filter(x=>/^bot-[\dTZ-]+\.sqlite3$/.test(x)).sort().reverse();
    for(const file of files.slice(keepN)) {
      try { fs.unlinkSync(path.join(directory,file)); } catch {}
    }
    this.writeBackupManifest(directory);
    return target;
  }

  writeBackupManifest(directory) {
    const files=fs.readdirSync(directory).filter(x=>/^bot-[\dTZ-]+\.sqlite3$/.test(x)).sort();
    const entries=[];
    for(const name of files) {
      try {
        const full=path.join(directory,name);
        const hash=createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        entries.push({ file:name, sha256:hash, bytes:fs.statSync(full).size });
      } catch {                            }
    }
    const manifest={ generatedAt:new Date().toISOString(), schemaVersion:SCHEMA_VERSION, files:entries };
    fs.writeFileSync(path.join(directory,'manifest.json'),JSON.stringify(manifest,null,2));
    return manifest;
  }


  close(){
    if(this.db.isOpen)this.db.close();
    this.closed=true;
  }
}


export function openReadOnly(file) {
  return new BotStorage(file, { readOnly: true });
}
