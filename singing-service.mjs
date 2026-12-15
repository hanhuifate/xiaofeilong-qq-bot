import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const MAX_AUDIO_BYTES=128*1024*1024;
const MAX_SCORE_BYTES=4*1024*1024;
const ABC_PITCHES={
 60:'C',62:'D',64:'E',65:'F',67:'G',69:'A',71:'B',
 72:'c',74:'d',76:'e',77:'f',79:'g',81:'a',83:'b',
};

export function expandSingingPath(value){
 const raw=String(value||'').trim();
 if(!raw)return '';
 if(raw==='~')return os.homedir();
 if(raw.startsWith('~/')||raw.startsWith('~\\'))return path.join(os.homedir(),raw.slice(2));
 return path.resolve(raw);
}

export function normalizeSingingServiceConfig(input={}){
 const baseUrl=String(input.serviceUrl||input.baseUrl||'http://127.0.0.1:9880').replace(/\/+$/,'');
 const parsed=new URL(baseUrl);
 if(parsed.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname))
  throw Error('SINGING_SERVICE_URL_INVALID');
 return {
  enabled:input.enabled===true,
  provider:String(input.provider||'feiyu-voice-service'),
  baseUrl,
  apiKeyFile:expandSingingPath(input.apiKeyFile),
  voice:String(input.voice||'feiyu'),
  coverVoice:String(input.coverVoice||'feiyu'),
  svcBackend:['soulx','seedvc'].includes(input.svcBackend)
   ? input.svcBackend
   : input.svcBackend
     ? 'seedvc'
     : (String(input.provider||'').includes('seed')?'seedvc':'soulx'),
  svcPasses:Math.max(1,Math.min(3,Math.round(
   input.svcPasses===undefined||input.svcPasses===null?2:Number(input.svcPasses),
  )||2)),


  coverPitchMode:'original',
  coverSemitones:0,
  scoreRoot:expandSingingPath(input.scoreRoot||'~/.dafeilong-runtime/voice/singing'),
  coverRoot:expandSingingPath(input.coverRoot||"./runtime/optional/DafeilongVoice/covers"),
  outputDir:expandSingingPath(input.outputDir||'~/.dafeilong-runtime/singing-output'),
  pollIntervalMs:Math.max(250,Math.min(10000,Number(input.pollIntervalMs)||1500)),
  timeoutSeconds:Math.max(30,Math.min(3600,Number(input.timeoutSeconds)||1800)),
  maxChars:Math.max(1,Math.min(1000,Number(input.maxChars)||300)),
  separationBackend:['msst','demucs'].includes(input.separationBackend)?input.separationBackend:'msst',
  songs:input.songs&&typeof input.songs==='object'?input.songs:{},
 };
}

function normalizeAlias(value){
 return String(value||'').toLocaleLowerCase('zh-CN').replace(/[\s《》「」『』"'“”‘’_\-—，,。.!！?？:：;；/\\]+/g,'');
}

export function selectSingingSong(request, songs={}){
 const wanted=normalizeAlias(request);
 if(!wanted)return null;
 for(const [id,song] of Object.entries(songs)){
  if(normalizeAlias(id)===wanted)return {id,...song};
  const aliases=[song.title,...(Array.isArray(song.aliases)?song.aliases:[])];
  if(aliases.some(alias=>normalizeAlias(alias)===wanted))return {id,...song};
  if(aliases.some(alias=>alias&&wanted.includes(normalizeAlias(alias))))return {id,...song};
 }
 return null;
}

export function detectSingingRequest(text,songs={}){
 const value=String(text||'').trim();
 if(!value)return null;
 const trigger=/(?:清唱|唱一首|唱一段|唱首|唱一下|唱一个|唱吧|能不能唱|可以唱|会唱|来一首|来一段|给我唱|给你唱|唱\s*[A-Za-z]|唱.*《)/i;
 if(!trigger.test(value))return null;
 const matched=selectSingingSong(value,songs);
 const quoted=value.match(/[《「『“"]([^》」』”"]{1,60})[》」』”"]/)?.[1]?.trim()||'';
 return {mode:matched?.coverSource?'cover':'singing',song:matched?.id||null,title:matched?.title||quoted,
  ...(/后半(?:段|部分)?/.test(value)?{section:'second_half'}:{})};
}

function chineseCharacters(text){
 return [...String(text||'')].filter(char=>{
  const code=char.codePointAt(0);
  return (code>=0x3400&&code<=0x9fff)||char==='_';
 });
}

const CJK=/[\u3400-\u9fff]/;
const SONG_STOP=new Set(['歌','唱歌','歌曲','一首歌','一段','这个','那个','什么','歌名','听听','一下','一遍']);

export function cleanSingingLyrics(value){
 let text=String(value||'');
 text=text.replace(/[（(【\[][^）)】\]]*[）)】\]]/g,segment=>{
  const inner=segment.replace(/[（(【\[）)】\]]/g,'');
  return CJK.test(inner)?` ${inner} `:' ';
 });
 text=text.replace(/[A-Za-z]+/g,' ').replace(/[0-9０-９]+/g,' ');
 text=text.replace(/[^\u3400-\u9fff\s，。！？、；：…—～·]/g,' ');
 return text.replace(/\s+/g,' ').trim();
}

export function extractSongRequest(text){
 const value=String(text||'').trim();
 if(!value||!/唱|点歌|来一首|来一段|听一首/.test(value))return {title:'',artist:''};
 const body=value.replace(/[（(【\[][^）)】\]]*[）)】\]]/g,' ').replace(/\s+/g,' ').trim();
 const quoted=body.match(/[《「『“"]([^》」』”"]{1,40})[》」』”"]/);
 if(quoted)return {title:quoted[1].trim(),artist:''};

 const stripped=body.replace(/^(?:再|又|重新)?(?:就)?(?:你)?(?:会|能|可以|能不能|可不可以)?(?:给我|帮我|请你)?(?:唱|点歌|来|听)(?:一首|一段|一下|一个|一次|首|段)?\s*/,'').trim();
 if(!stripped||stripped===body)return {title:'',artist:''};
 const parts=stripped.match(/^([^\s的]{2,20})的\s*(.{1,40})$/);
 const title=String(parts?parts[2]:stripped).replace(/[，。！？!?,.;；、]+$/,'').replace(/[吗呢吧啊呀嘛]+$/,'').trim();
 if(title.length<2||title.length>40||SONG_STOP.has(title))return {title:'',artist:''};
 return {title,artist:parts?parts[1]:''};
}
export const extractSongName=text=>extractSongRequest(text).title;

function pitchFor(index, codePoint){
 const phrase=[[60,62,64,67],[62,64,67,69],[64,67,69,72],[62,64,65,67]];
 const group=phrase[Math.floor(index/16)%phrase.length];
 const offset=Math.abs(Number(codePoint)||index)%group.length;
 return group[offset];
}

export function buildSimpleSingingScore(text,{bpm=82,title='DaFeiLong Singing'}={}){
 const chars=chineseCharacters(text);
 if(!chars.length)throw Error('SINGING_LYRICS_EMPTY');
 if(chars.length>600)throw Error('SINGING_LYRICS_TOO_LONG');
 const notes=[];
 for(const [index,char] of chars.entries()){
  if(char==='_'){notes.push('_');continue;}
  const midi=pitchFor(index,char.codePointAt(0));
  notes.push(ABC_PITCHES[midi]||'C');
 }
 const bars=[];
 for(let i=0;i<notes.length;i+=4)bars.push(notes.slice(i,i+4).join(' '));
 const safeTitle=String(title).replace(/[\r\n]/g,' ').slice(0,80)||'DaFeiLong Singing';
 return `X:1\nT:${safeTitle}\nM:4/4\nL:1/4\nQ:1/4=${Math.round(bpm)}\nK:C\n${bars.join(' | ')} |\n`;
}

function safeInside(root, candidate){
 const resolvedRoot=path.resolve(root);
 const resolved=path.resolve(candidate);
 if(resolved!==resolvedRoot&&!resolved.startsWith(resolvedRoot+path.sep))throw Error('SINGING_SCORE_PATH_INVALID');
 return resolved;
}

function resolveConfiguredScore(root,value){
 const raw=String(value||'').trim();
 if(!raw)return '';
 if(path.isAbsolute(raw))return safeInside(root,expandSingingPath(raw));
 return safeInside(root,path.join(root,raw));
}

export class FeiyuSingingService {
 constructor(config={},options={}){
  this.config=normalizeSingingServiceConfig(config);
  this.fetchImpl=options.fetchImpl||globalThis.fetch;
  this.sleep=options.sleep||(ms=>new Promise(resolve=>setTimeout(resolve,ms)));
  fs.mkdirSync(this.config.outputDir,{recursive:true});
  fs.mkdirSync(this.config.scoreRoot,{recursive:true});
 }

 status(){
  return {
   provider:this.config.provider,
   enabled:this.config.enabled,
   serviceUrl:this.config.baseUrl,
   configured:!!this.config.apiKeyFile&&fs.existsSync(this.config.apiKeyFile),
   scoreRoot:this.config.scoreRoot,
   coverRoot:this.config.coverRoot,
   separationBackend:this.config.separationBackend,
   songs:Object.keys(this.config.songs).length,
   coverVoice:this.config.coverVoice,
   coverPitchMode:this.config.coverPitchMode,
   svcBackend:this.config.svcBackend,
   svcPasses:this.config.svcPasses,
  };
 }

 #apiKey(){
  if(!this.config.apiKeyFile||!fs.existsSync(this.config.apiKeyFile))throw Error('SINGING_SERVICE_KEY_NOT_READY');
  const key=fs.readFileSync(this.config.apiKeyFile,'utf8').trim();
  if(key.length<16)throw Error('SINGING_SERVICE_KEY_INVALID');
  return key;
 }

 async #request(route,options={}){
  const timeoutMs=Math.max(1000,Number(options.timeoutMs)||this.config.timeoutSeconds*1000);
  const {timeoutMs:_ignored,auth=true,...requestOptions}=options;
  const headers=new Headers(options.headers||{});
  headers.set('Connection','close');
  if(auth!==false)headers.set('Authorization','Bearer '+this.#apiKey());
  const response=await this.fetchImpl(this.config.baseUrl+route,{
   ...requestOptions,
   headers,
   signal:AbortSignal.timeout(timeoutMs),
  });
  if(!response.ok){
   let detail='';
   try{detail=(await response.json())?.detail||'';}catch{}
   throw Error(`SINGING_SERVICE_HTTP_${response.status}${detail?`: ${String(detail).slice(0,240)}`:''}`);
  }
  return response;
 }

 async capabilities(){
  if(!this.config.enabled)throw Error('SINGING_SERVICE_DISABLED');
  await this.#request('/health',{auth:false,timeoutMs:5000});
  const body=await (await this.#request('/v1/capabilities',{timeoutMs:5000})).json();
  const singing=body?.singing;
  return {
   provider:this.config.provider,
   ready:singing?.available===true,
   serviceVersion:body?.version,
   singing:singing||{available:false},
   queue:body?.queue||null,
  };
 }

 async #upload(file,{maxBytes=MAX_SCORE_BYTES}={}){
  const details=fs.statSync(file);
  if(!details.isFile()||details.size<1||details.size>maxBytes)throw Error('SINGING_ASSET_INVALID');
  const form=new FormData();
  form.append('file',new Blob([fs.readFileSync(file)],{type:'application/octet-stream'}),path.basename(file));
  const response=await this.#request('/v1/assets',{method:'POST',body:form});
  const result=await response.json();
  if(!/^[a-f0-9]{32}$/.test(String(result?.id||'')))throw Error('SINGING_UPLOAD_UNCONFIRMED');
  return String(result.id);
 }

 async #wait(jobId){
  const deadline=Date.now()+this.config.timeoutSeconds*1000;
  let consecutiveErrors=0;
  while(Date.now()<deadline){
   let job;
   try{
    job=await (await this.#request(`/v1/jobs/${encodeURIComponent(jobId)}`,{timeoutMs:15000})).json();
    consecutiveErrors=0;
   }catch(error){
    if(++consecutiveErrors>=5)throw error;
    await this.sleep(this.config.pollIntervalMs);
    continue;
   }
   if(job.status==='success')return job;
   if(job.status==='failed'||job.status==='interrupted')
    throw Error(`SINGING_JOB_${String(job.status).toUpperCase()}: ${String(job.error||'').slice(0,400)}`);
   await this.sleep(this.config.pollIntervalMs);
  }
  throw Error('SINGING_JOB_TIMEOUT');
 }

 async #download(job){
  const response=await this.#request(`/v1/jobs/${encodeURIComponent(job.id)}/audio`);
  const bytes=Buffer.from(await response.arrayBuffer());
  if(bytes.length<45||bytes.length>MAX_AUDIO_BYTES||bytes.subarray(0,4).toString('ascii')!=='RIFF')
   throw Error('SINGING_AUDIO_INVALID');
  const output=path.join(this.config.outputDir,`${randomUUID()}.wav`);
  fs.writeFileSync(output,bytes,{flag:'wx'});
  return {file:output,bytes:bytes.length,durationSeconds:Number(job.audio?.duration_seconds)||null};
 }

 async synthesize({text,song='',lyrics='',scoreFile='',title=''}={}){
  if(!this.config.enabled)throw Error('SINGING_SERVICE_DISABLED');
  const matched=selectSingingSong(song||text,this.config.songs);
  if(song&&!matched&&!scoreFile)throw Error('SINGING_SONG_SOURCE_REQUIRED');
  let inputPath=scoreFile?resolveConfiguredScore(this.config.scoreRoot,scoreFile):'';
  let singingLyrics=String(lyrics||matched?.lyrics||'').trim();
  let resolvedTitle=String(title||matched?.title||song||'大肥龙演唱').slice(0,80);
  let generated=false;
  if(matched?.scoreFile){
   inputPath=resolveConfiguredScore(this.config.scoreRoot,matched.scoreFile);
   singingLyrics=String(lyrics||matched.lyrics||text||'').trim();
  }
  if(!inputPath){


   throw Error('SINGING_SCORE_REQUIRED');
  } else if(singingLyrics) {


   singingLyrics=cleanSingingLyrics(singingLyrics);
  }
  if(!fs.existsSync(inputPath))throw Error('SINGING_SCORE_NOT_FOUND');
  if(!['.abc','.mid','.midi'].includes(path.extname(inputPath).toLowerCase()))throw Error('SINGING_SCORE_FORMAT_INVALID');
  const assetId=await this.#upload(inputPath);
  const payload={voice:this.config.voice,score_id:assetId,attempts:2};
  if(singingLyrics)payload.lyrics=singingLyrics;
  const submitted=await (await this.#request('/v1/singing',{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify(payload),
  })).json();
  if(!/^[a-f0-9]{32}$/.test(String(submitted?.id||'')))throw Error('SINGING_JOB_UNCONFIRMED');
  const job=await this.#wait(String(submitted.id));
  const quality=job.result?.quality;
  if(quality?.ok!==true)throw Error('SINGING_QUALITY_REJECTED');
  const downloaded=await this.#download(job);
  return {
   file:downloaded.file,
   provider:this.config.provider,
   song:matched?.id||null,
   title:resolvedTitle,
   generatedScore:generated,
   scoreFile:inputPath,
   jobId:String(job.id),
   bytes:downloaded.bytes,
   durationSeconds:downloaded.durationSeconds,
   quality,
  };
 }

 async synthesizeCover({
  song='',sourceFile='',start=0,duration=null,diffusionSteps=50,section='selected',svcBackend='',
  svcSteps=32,svcCfg=3,svcPasses=null,
  separateMix=false,separationBackend='',mixProfile='standard',targetLufs=-14,
 }={}){
  if(!this.config.enabled)throw Error('SINGING_SERVICE_DISABLED');
  const base=selectSingingSong(song,this.config.songs);
  const voice=this.config.coverVoice;
  const passes=Math.max(1,Math.min(3,Math.round(
    svcPasses===null||svcPasses===undefined
      ? Number(this.config.svcPasses)
      : Number(svcPasses),
  )))||2;
  const pitchMode='original',semitones=0;
  if(section!=='selected'&&!base?.sections?.[section])throw Error('COVER_SECTION_NOT_CONFIGURED');
  const matched=section==='selected'?base:{...base,...base.sections[section]};
  if(section!=='selected'){start=matched.coverStart;duration=matched.coverDuration;}
  if(matched?.preferPreRendered===true&&matched?.preRenderedFile&&voice===(matched.preRenderedVoice||'feiyu')&&pitchMode==='original'){
   const source=resolveConfiguredScore(this.config.coverRoot,matched.preRenderedFile);
   if(!fs.existsSync(source))throw Error('COVER_PRERENDERED_NOT_FOUND');
   if(path.extname(source).toLowerCase()!=='.wav')throw Error('COVER_PRERENDERED_FORMAT_INVALID');
   const sourceSha256=createHash('sha256').update(fs.readFileSync(source)).digest('hex');
   const expected=String(matched.preRenderedSha256||'').toLowerCase();
   if(!/^[a-f0-9]{64}$/.test(expected)||sourceSha256!==expected)
    throw Error('COVER_PRERENDERED_HASH_MISMATCH');
   const output=path.join(this.config.outputDir,`${randomUUID()}.wav`);
   fs.copyFileSync(source,output,fs.constants.COPYFILE_EXCL);
   return {
    file:output,
    provider:this.config.provider,
    song:matched.id,
    title:matched.title,
    pipeline:'verified-pre-rendered',
    voice,
    timingPreserved:true,
    preRendered:true,
    sourceMessageId:String(matched.preRenderedSourceMessageId||''),
    sourceSha256,
    bytes:fs.statSync(output).size,
    durationSeconds:Number(matched.preRenderedDurationSeconds)||null,
   };
  }
  const configured=sourceFile||matched?.coverSource||'';
  if(!configured)throw Error('COVER_SOURCE_NOT_FOUND');
  const source=resolveConfiguredScore(this.config.coverRoot,configured);
  if(!fs.existsSync(source))throw Error('COVER_SOURCE_NOT_FOUND');
  if(!['.wav','.flac','.mp3','.m4a','.ogg'].includes(path.extname(source).toLowerCase()))
   throw Error('COVER_SOURCE_FORMAT_INVALID');
  const assetId=await this.#upload(source,{maxBytes:MAX_AUDIO_BYTES});
  const selectedBackend=svcBackend
    ? (['soulx','seedvc'].includes(svcBackend)?svcBackend:'seedvc')
    : this.config.svcBackend||'soulx';
  const payload={
   audio_id:assetId,
   voice,
   pitch_mode:pitchMode,
   semitone_shift:semitones,
   start:Math.max(0,Number(start)||0),
   svc_backend:selectedBackend,
   svc_steps:Math.max(8,Math.min(80,Number(svcSteps)||32)),
   svc_cfg:Math.max(0.1,Math.min(10,Number(svcCfg)||3)),
   soulx_passes:passes,
   diffusion_steps:Math.max(10,Math.min(100,Number(diffusionSteps)||50)),
   separate_mix:separateMix===true,
   separation_backend:['msst','demucs'].includes(separationBackend)?separationBackend:this.config.separationBackend,
   mix_profile:mixProfile==='lowband-safe'?'lowband-safe':'standard',
   target_lufs:Math.max(-30,Math.min(-5,Number(targetLufs)||-14)),
  };
  if(duration!==null&&duration!==undefined&&Number(duration)>0)payload.duration=Math.min(300,Number(duration));
  const submitted=await (await this.#request('/v1/cover',{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify(payload),
  })).json();
  if(!/^[a-f0-9]{32}$/.test(String(submitted?.id||'')))throw Error('COVER_JOB_UNCONFIRMED');
  const job=await this.#wait(String(submitted.id));
  const downloaded=await this.#download(job);
  return {
   file:downloaded.file,
   provider:this.config.provider,
   song:matched?.id||null,
   title:matched?.title||song||'大肥龙翻唱',
   pipeline:job.result?.pipeline||'human-vocal-seedvc',
   voice:job.result?.voice||voice,
   conversionBackend:job.result?.conversion_backend||payload.svc_backend,
   soulxPasses:job.result?.soulx_passes??payload.soulx_passes,
   conversion:job.result?.conversion||null,
   pitch:job.result?.pitch||null,
   section,sourceStart:payload.start,sourceDuration:payload.duration,
   timingPreserved:job.result?.timing_preserved!==false,
   separationBackend:job.result?.separation?.backend||payload.separation_backend,
   harmonyPreserved:job.result?.harmony_preserved===true,
   technicalChecksPassed:job.result?.technical_checks_passed===true,
   jobId:String(job.id),
   bytes:downloaded.bytes,
   durationSeconds:downloaded.durationSeconds,
  };
 }
}
