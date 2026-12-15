import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';


const PUBLIC_KEY='-----BEGIN PUBLIC KEY-----\nMIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB\n-----END PUBLIC KEY-----';
const simple=value=>String(value||'').normalize('NFKC').replace(/[\s《》「」()（）\-_'"·]/g,'').toLowerCase();
const variant=title=>/live|现场|翻唱|伴奏|demo|remix|纯音乐|降调|升调/i.test(title);
function oneEdit(a,b){
 if(a===b)return true;
 if(Math.abs(a.length-b.length)>1)return false;
 if(a.length===b.length){let diff=0;for(let i=0;i<a.length;i++)if(a[i]!==b[i]&&++diff>1)return false;return true;}
 const short=a.length<b.length?a:b,long=a.length<b.length?b:a;
 let i=0;while(i<short.length&&short[i]===long[i])i++;
 return short.slice(i)===long.slice(i+1);
}

export function sameName(a,b){
 const x=simple(a),y=simple(b);
 return !!x&&!!y&&(x===y||oneEdit(x,y));
}
const CDN_MIRROR_HOSTS=['m701.music.126.net','m702.music.126.net','m703.music.126.net','m801.music.126.net'];
function cleanQuery(value){
 const text=String(value||'').trim();
 return /[\u3400-\u9fff]/.test(text)&&!variant(text)?text.replace(/\([^)]*[A-Za-z][^)]*\)|（[^）]*[A-Za-z][^）]*）/g,'').trim():text;
}
function mediaCandidates(value){
 const original=new URL(value);
 if(!['http:','https:'].includes(original.protocol)||!original.hostname.endsWith('.music.126.net'))
  throw Error('MUSIC_SOURCE_DOWNLOAD_HOST_REJECTED');
 const hosts=[original.hostname,...CDN_MIRROR_HOSTS.filter(host=>host!==original.hostname)];
 return hosts.map(host=>{
  const url=new URL(original.href);
  url.hostname=host;
  return url;
 });
}
function lyricLines(lrc){
 return String(lrc||'').split(/\r?\n/).map(line=>{
  const match=line.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
  return match?{at:Number(match[1])*60+Number(match[2]),text:match[3].trim()}:null;
 }).filter(line=>line?.text);
}
function aes(data,key){
 const cipher=crypto.createCipheriv('aes-128-cbc',key,Buffer.from('0102030405060708'));
 return Buffer.concat([cipher.update(data),cipher.final()]).toString('base64');
}
function encode(payload){
 const secret=Buffer.from(crypto.randomBytes(16).toString('hex').slice(0,16));
 const first=aes(Buffer.from(JSON.stringify(payload)),Buffer.from('0CoJUm6Qyw8W8jud'));
 return {params:aes(Buffer.from(first),Buffer.from(secret).reverse()),
  encSecKey:crypto.publicEncrypt({key:PUBLIC_KEY,padding:crypto.constants.RSA_NO_PADDING},Buffer.concat([Buffer.alloc(112),secret])).toString('hex')};
}

export class MusicfoxSourceResolver{
 constructor(config={},options={}){
  this.config=config;this.fetch=options.fetchImpl||globalThis.fetch;
  this.cookieFile=config.cookieFile||path.join(os.homedir(),'AppData/Local/go-musicfox/cookie');
  this.root=path.resolve(config.cacheDir||"./runtime/optional/DafeilongVoice/covers/sources");
  this.maxBytes=Math.min(128*1024*1024,Number(config.maxBytes)||128*1024*1024);
  this.inFlight=new Map();
 }
 cookies(endpoint){
  let rows=[];
  try{rows=JSON.parse(fs.readFileSync(this.cookieFile,'utf8'));}catch{return new Map();}
  if(!Array.isArray(rows))return new Map();
  const cookies=new Map(),u=new URL(endpoint);
  for(const row of rows.filter(c=>typeof c.Domain==='string'&&
   (c.Persistent!==true||!c.Expires||Date.parse(c.Expires)>Date.now())&&
   (u.hostname===c.Domain.replace(/^\./,'')||u.hostname.endsWith('.'+c.Domain.replace(/^\./,'')))&&
   u.pathname.startsWith(c.Path||'/')).sort((a,b)=>(a.Path||'').length-(b.Path||'').length)){
   if(typeof row.Name==='string'&&typeof row.Value==='string')cookies.set(row.Name,row.Value);
  }
  return cookies;
 }
 async post(endpoint,payload){
  const url='https://music.163.com'+endpoint,cookies=this.cookies(url);
  const response=await this.fetch(url,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',
   Referer:'https://music.163.com/',Cookie:[...cookies].map(([k,v])=>k+'='+v).join('; ')},
   body:new URLSearchParams(encode({...payload,csrf_token:cookies.get('__csrf')||''})),signal:AbortSignal.timeout(25000)});
  if(!response.ok)throw Error('MUSIC_SOURCE_HTTP_FAILED');
  return response.json();
 }
 async lyrics(id){
  const response=await this.post('/weapi/song/lyric',{id:String(id),lv:'-1',kv:'-1',tv:'-1'});
  if(response.code!==200)throw Error('MUSIC_SOURCE_LYRICS_FAILED');
  const original=String(response.lrc?.lyric||''),translated=String(response.tlyric?.lyric||'');
  return {original,translated,originalLines:lyricLines(original),translatedLines:lyricLines(translated),
   noLyric:response.nolyric===true,uncollected:response.uncollected===true};
 }


 async resolveById(id){
  const key=String(id||'').replace(/^netease-/,'');
  if(!/^\d+$/.test(key))throw Error('MUSIC_SOURCE_ID_INVALID');
  const detail=await this.post('/weapi/v3/song/detail',{c:JSON.stringify([{id:Number(key)}]),ids:JSON.stringify([Number(key)])});
  const song=(detail.songs||[])[0];
  if(!song)return {status:'not_found',notice:'这个 id 在网易云查不到对应歌曲。'};
  const title=String(song.name||''),artist=String((song.ar||song.artists||[]).map(a=>a.name).filter(Boolean)[0]||'');
  const result=await this.lookup(title,artist,song);
  if(result.status==='ready'&&String(result.id)!==key){
   return {status:'not_found',id:key,notice:'指定的这个版本没拿到完整音源；没有换成同名的其他版本。'};
  }
  return result;
 }
 async resolve(query,{artist=''}={}){
  const title=cleanQuery(query),singer=String(artist||'').trim();
  if(!title||title.length>100||singer.length>60)throw Error('MUSIC_SOURCE_QUERY_INVALID');
  const key=simple(title)+'|'+simple(singer);
  if(this.inFlight.has(key))return this.inFlight.get(key);
  const promise=this.lookup(title,singer).finally(()=>this.inFlight.delete(key));
  this.inFlight.set(key,promise);return promise;
 }

 cached(title,artist){
  let names=[];try{names=fs.readdirSync(this.root).filter(name=>name.endsWith('.json'));}catch{return null;}
  const hits=[];
  for(const name of names){
   try{
    const saved=JSON.parse(fs.readFileSync(path.join(this.root,name),'utf8'));
    if(!saved?.id||!saved.title||simple(saved.title)!==simple(title))continue;
    const file=path.join(this.root,'netease-'+saved.id+'.'+saved.extension);
    if(!saved.sha256||!fs.existsSync(file))continue;
    if(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==saved.sha256)continue;
    const artists=Array.isArray(saved.artists)?saved.artists:[];
    hits.push({saved,file,artistMatch:!artist||artists.some(a=>sameName(a,artist))});
   }catch{}
  }
  if(!hits.length)return null;
  const strict=hits.filter(x=>x.artistMatch);
  if(strict.length)return this.readyFrom(strict[0].saved,strict[0].file,true);
  if(hits.length>1)return {status:'ambiguous',candidates:hits.slice(0,3).map(x=>({title:x.saved.title,artists:x.saved.artists})),
   notice:'缓存里有多首同名歌曲，请补一句歌手名或版本再点。'};
  return this.readyFrom(hits[0].saved,hits[0].file,true);
 }
 readyFrom(saved,file,cached){
  const lrc=path.join(this.root,'netease-'+saved.id+'.lrc');
  return {status:'ready',...saved,file,cached,lyricsFile:fs.existsSync(lrc)?lrc:saved.lyricsFile||''};
 }
 async search(query,{artist=''}={}){
  if(this.config.enabled!==true)return {status:'disabled',candidates:[]};
  const title=String(query||'').trim();
  if(!title||title.length>100||String(artist).length>60)throw Error('MUSIC_SOURCE_QUERY_INVALID');
  const response=await this.post('/weapi/cloudsearch/pc',{s:[title,artist].filter(Boolean).join(' '),type:'1',limit:'12',offset:'0'});
  if(response.code!==200)throw Error('MUSIC_SOURCE_SEARCH_FAILED');
  const candidates=(response.result?.songs||[]).filter(s=>/^\d+$/.test(String(s.id))).map(s=>({
   id:String(s.id),title:String(s.name||''),artists:(s.ar||s.artists||[]).map(a=>a.name),
   album:s.al?.name||s.album?.name||'',durationSeconds:Number(s.dt||s.duration)/1000}));
  return {status:candidates.length?'found':'empty',candidates};
 }
 async lookup(title,artist,selectedSong=null){
  if(this.config.enabled!==true)return {status:'disabled'};
  const cached=selectedSong?null:this.cached(title,artist);
  if(cached)return cached;
  const response=selectedSong?{code:200,result:{songs:[selectedSong]}}:
   await this.post('/weapi/cloudsearch/pc',{s:[title,artist].filter(Boolean).join(' '),type:'1',limit:'12',offset:'0'});
  if(response.code!==200)throw Error('MUSIC_SOURCE_SEARCH_FAILED');
  const rows=(response.result?.songs||[]).map(s=>({id:String(s.id),title:s.name,
   artists:(s.ar||s.artists||[]).map(a=>a.name),album:s.al?.name||s.album?.name||'',durationSeconds:Number(s.dt||s.duration)/1000}))
   .filter(s=>/^\d+$/.test(s.id)&&simple(s.title)===simple(title)&&
    (variant(title)||!variant(s.title))&&s.durationSeconds>30);
  let exact=artist?rows.filter(s=>s.artists.some(a=>sameName(a,artist))):rows;
  if(artist&&!exact.length&&rows.length>1)
   return {status:'ambiguous',candidates:rows.slice(0,3).map(s=>({title:s.title,artists:s.artists})),
    notice:`找到了 ${rows.length} 个同名版本，但没有一个歌手与「${artist}」完全对得上；请确认歌手后再点，避免用错人的版本。`};


  if(artist&&!exact.length&&rows.length===1)exact=rows;
  if(!exact.length)return {status:'not_found',query:title,notice:'未找到歌名和指定版本一致的音源；没有自动换成翻唱、现场或 DEMO。'};
  for(const selected of exact){
   const stem='netease-'+selected.id,metadataFile=path.join(this.root,stem+'.json');
   try{
    const saved=JSON.parse(fs.readFileSync(metadataFile,'utf8')),file=path.join(this.root,stem+'.'+saved.extension);
    if(['mp3','flac','m4a','wav'].includes(saved.extension)&&fs.existsSync(file)&&
     crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')===saved.sha256)
     return {status:'ready',...saved,file,lyricsFile:fs.existsSync(path.join(this.root,stem+'.lrc'))?path.join(this.root,stem+'.lrc'):'',
      cached:true};
   }catch{}
   for(const level of ['lossless','exhigh','standard']){
    let result;
    try{
     result=await this.post('/weapi/song/enhance/player/url/v1',{ids:JSON.stringify([Number(selected.id)]),level,encodeType:level==='lossless'?'flac':'mp3'});
    }catch{continue;}
    const item=result.data?.find(d=>String(d.id)===selected.id);
    if(!item||item.code!==200||!item.url||item.freeTrialInfo||
     (Number(item.time)>0&&Number(item.time)<selected.durationSeconds*1000-2000))continue;
    if(Number(item.size)>this.maxBytes)throw Error('MUSIC_SOURCE_TOO_LARGE');


    for(const url of mediaCandidates(item.url)){
     let download;
     try{download=await this.fetch(url.href,{redirect:'error',signal:AbortSignal.timeout(120000)});}
     catch{continue;}
     if(!download.ok){try{await download.body?.cancel()}catch{};continue;}
     const announced=Number(download.headers.get('content-length'));
     if(announced>this.maxBytes)throw Error('MUSIC_SOURCE_TOO_LARGE');
     const chunks=[];let size=0;
     for await(const chunk of download.body){size+=chunk.length;if(size>this.maxBytes)throw Error('MUSIC_SOURCE_TOO_LARGE');chunks.push(Buffer.from(chunk));}
     const bytes=Buffer.concat(chunks);
     if(size<4096||(Number(item.size)>0&&Number(item.size)!==size))continue;
     const md5=crypto.createHash('md5').update(bytes).digest('hex');
     if(item.md5&&md5!==String(item.md5).toLowerCase())continue;
     const extension=String(item.type||'').toLowerCase();
     if(!['mp3','flac','m4a','wav'].includes(extension))throw Error('MUSIC_SOURCE_FORMAT_UNSUPPORTED');
     const sha256=crypto.createHash('sha256').update(bytes).digest('hex'),file=path.join(this.root,stem+'.'+extension);
     let lyrics={original:'',translated:'',originalLines:[],translatedLines:[],noLyric:false,uncollected:false};
     try{lyrics=await this.lyrics(selected.id);}catch{}
     const lyricsFile=lyrics.original?path.join(this.root,stem+'.lrc'):'';
     const saved={provider:'musicfox-netease',...selected,quality:item.level||level,extension,size,sha256,
      sourceUrl:'https://music.163.com/song?id='+selected.id,downloadedAt:new Date().toISOString(),
      lyricsFile,lyricsLineCount:lyrics.originalLines.length,translatedLyricsLineCount:lyrics.translatedLines.length};
     fs.mkdirSync(this.root,{recursive:true});fs.writeFileSync(file+'.part',bytes);fs.renameSync(file+'.part',file);
     if(lyricsFile)fs.writeFileSync(lyricsFile+'.part',lyrics.original);if(lyricsFile)fs.renameSync(lyricsFile+'.part',lyricsFile);
     fs.writeFileSync(metadataFile,JSON.stringify(saved,null,2));
     return {status:'ready',...saved,file,cached:false};
    }
   }
  }
  const account=await this.post('/weapi/nuser/account/get',{});
  const loggedIn=!!account.account;
  return {status:loggedIn?'unavailable':'needs_login',song:exact[0],loggedIn,
   notice:loggedIn?'已找到歌曲，但当前账号没有获得此版本的完整播放链接。没有换成试听、现场或 DEMO。':
    '已找到歌曲，但网易云未认可 musicfox 保存的登录状态；需要在 musicfox 重新登录后再试。没有下载或发送试听片段。'};
 }
}
