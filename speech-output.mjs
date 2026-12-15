import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const HERE=path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MODEL='Qwen3-TTS-12Hz-1.7B-Base';
const defaultRuntime=path.join(os.homedir(),'.dafeilong-runtime');

export function expandVoicePath(value,fallback=''){
 const raw=String(value??fallback??'').trim();
 if(!raw)return '';
 if(raw==='~')return os.homedir();
 if(raw.startsWith('~/')||raw.startsWith('~\\'))return path.join(os.homedir(),raw.slice(2));
 return path.resolve(raw);
}

export function normalizeVoiceOutputConfig(input={}){
 const pythonFallback=path.join(defaultRuntime,'voice-venv','Scripts','python.exe');
 const modelFallback=path.join(defaultRuntime,'voice','models',DEFAULT_MODEL);
 const singing=input.singing&&typeof input.singing==='object'?input.singing:{};
 return {
  enabled:input.enabled===true,
  provider:String(input.provider||'qwen3-tts'),
  allowBuiltin:input.allowBuiltin===true,
  pythonPath:expandVoicePath(input.pythonPath,pythonFallback),
  modelDir:expandVoicePath(input.modelDir,modelFallback),
  referenceAudio:expandVoicePath(input.referenceAudio),
  referenceText:String(input.referenceText||''),
  outputDir:expandVoicePath(input.outputDir,"./runtime/optional/DafeilongVoice/speech-output"),
  cacheRoot:expandVoicePath(input.cacheRoot,"./runtime/optional/DafeilongVoice"),
  language:String(input.language||'Chinese'),
  device:String(input.device||'cuda:0'),
  dtype:String(input.dtype||'float16'),
  xVectorOnly:input.xVectorOnly===true,
  doSample:input.doSample!==false,
  temperature:Math.max(0.1,Math.min(1.5,Number(input.temperature)||0.75)),
  topP:Math.max(0.5,Math.min(1,Number(input.topP)||0.92)),
  topK:Math.max(1,Math.min(100,Number(input.topK)||40)),
  repetitionPenalty:Math.max(1,Math.min(2,Number(input.repetitionPenalty)||1.05)),
  maxChars:Math.max(1,Math.min(2000,Number(input.maxChars)||600)),
  longVoiceMaxChars:Math.max(600,Math.min(10000,Number(input.longVoiceMaxChars)||4000)),
  longVoiceMaxSeconds:Math.max(30,Math.min(600,Number(input.longVoiceMaxSeconds)||300)),
  longVoiceChunkChars:Math.max(40,Math.min(300,Number(input.longVoiceChunkChars)||110)),
  longVoiceGapMs:Math.max(0,Math.min(2000,Number(input.longVoiceGapMs)||180)),
  timeoutSeconds:Math.max(20,Math.min(600,Number(input.timeoutSeconds)||180)),
  startupTimeoutSeconds:Math.max(30,Math.min(900,Number(input.startupTimeoutSeconds)||300)),
  singing:{
   enabled:singing.enabled===true,
   provider:String(singing.provider||input.provider||'qwen3-tts'),
   referenceAudio:expandVoicePath(singing.referenceAudio),
   referenceText:String(singing.referenceText||''),
   language:String(singing.language||input.language||'Chinese'),
   xVectorOnly:singing.xVectorOnly===true,
   doSample:singing.doSample!==false,
   temperature:Math.max(0.1,Math.min(1.5,Number(singing.temperature)||0.82)),
   topP:Math.max(0.5,Math.min(1,Number(singing.topP)||0.95)),
   topK:Math.max(1,Math.min(100,Number(singing.topK)||45)),
   repetitionPenalty:Math.max(1,Math.min(2,Number(singing.repetitionPenalty)||1.05)),
   maxChars:Math.max(1,Math.min(1000,Number(singing.maxChars)||300)),
   timeoutSeconds:Math.max(20,Math.min(600,Number(singing.timeoutSeconds)||240)),
  },
 };
}

export function splitVoiceText(text,maxChars=110){
 const clean=typeof text==='string'?text.replace(/\r/g,'').trim():'';
 const limit=Math.max(20,Math.min(300,Number(maxChars)||110));
 if(!clean)return [];
 const sentences=clean.match(/[^。！？!?；;\n]+[。！？!?；;]?|\n/g)||[clean];
 const chunks=[];
 let current='';
 const flush=()=>{if(current.trim())chunks.push(current.trim());current='';};
 for(const sentence of sentences){
  const value=sentence.trim();
  if(!value)continue;
  if(value.length>limit){
   flush();
   for(let offset=0;offset<value.length;offset+=limit)chunks.push(value.slice(offset,offset+limit));
   continue;
  }
  if(current.length+value.length>limit)flush();
  current+=value;
 }
 flush();
 return chunks;
}

export class QwenVoiceSynthesizer {
 constructor(config={}){
  this.config=normalizeVoiceOutputConfig(config);
  this.child=null;
  this.starting=null;
  this.ready=false;
  this.lastReady=null;
  this.stderrTail='';
  this.pending=new Map();
  this.serial=Promise.resolve();
  this.outputDir=this.config.outputDir;
  fs.mkdirSync(this.outputDir,{recursive:true});
  this.#cleanupOutputs();
 }

 status(){
  return {
   provider:this.config.provider,
   model:path.basename(this.config.modelDir),
   device:this.config.device,
   ready:this.ready,
   starting:!!this.starting,
   referenceAudio:path.basename(this.config.referenceAudio||''),
   profiles:{
    speech:{ready:this.ready,referenceAudio:path.basename(this.config.referenceAudio||'')},
    singing:{enabled:this.config.singing.enabled,ready:this.ready,referenceAudio:path.basename(this.config.singing.referenceAudio||'')},
   },
   lastReady:this.lastReady,
  };
 }

 #profile(profile='speech'){
  if(profile==='speaking'||profile==='speech')return this.config;
  if(profile==='singing')return this.config.singing;
  throw Error('VOICE_PROFILE_INVALID');
 }

 async synthesize(text,options={}){
  const profile=typeof options==='string'?options:(options.profile||'speech');
  const voice=this.#profile(profile);
  const clean=typeof text==='string'?text.trim():'';
  if(profile==='singing'&&!voice.enabled)throw Error('VOICE_SINGING_UNAVAILABLE');
  if(!clean||clean.length>voice.maxChars)throw Error('VOICE_TEXT_INVALID');
  const work=this.serial.then(()=>this.#synthesize(clean,profile),()=>this.#synthesize(clean,profile));
  this.serial=work.catch(()=>{});
  return work;
 }

 async synthesizeLong(text){
  const clean=typeof text==='string'?text.trim():'';
  if(!clean||clean.length>this.config.longVoiceMaxChars)throw Error('VOICE_TEXT_INVALID');
  const work=this.serial.then(()=>this.#synthesizeLong(clean),()=>this.#synthesizeLong(clean));
  this.serial=work.catch(()=>{});
  return work;
 }

 async #synthesize(text,profile='speech'){
  if(!this.config.enabled)throw Error('CUSTOM_VOICE_DISABLED');
  const voice=this.#profile(profile);
  if(voice.provider!=='qwen3-tts')throw Error('CUSTOM_VOICE_PROVIDER_UNSUPPORTED');
  return this.#request({
   text,
   profile,
   language:voice.language,
   doSample:voice.doSample,
   temperature:voice.temperature,
   topP:voice.topP,
   topK:voice.topK,
   repetitionPenalty:voice.repetitionPenalty,
   timeoutSeconds:voice.timeoutSeconds,
  });
 }

 async #synthesizeLong(text){
  if(!this.config.enabled)throw Error('CUSTOM_VOICE_DISABLED');
  if(this.config.provider!=='qwen3-tts')throw Error('CUSTOM_VOICE_PROVIDER_UNSUPPORTED');
  const chunks=splitVoiceText(text,this.config.longVoiceChunkChars);
  if(!chunks.length)throw Error('VOICE_TEXT_INVALID');
  const files=[];
  let durationSeconds=0;
  for(const chunk of chunks){
   const result=await this.#synthesize(chunk,'speech');
   files.push(result.file);
   durationSeconds+=Number(result.durationSeconds)||0;
   if(durationSeconds+((chunks.length-1)*this.config.longVoiceGapMs/1000)>this.config.longVoiceMaxSeconds){
    throw Error('VOICE_TOO_LONG');
   }
  }
  const result=await this.#request({
   command:'concat',
   files,
   gapSeconds:this.config.longVoiceGapMs/1000,
  });
  return {...result,chunks:files.length,durationSeconds:Number(result.durationSeconds)||durationSeconds};
 }

 async #request(payload){
  await this.#ensureReady();
  const output=path.join(this.outputDir,`${randomUUID()}.wav`);
  const id=randomUUID();
  const {timeoutSeconds,...wirePayload}=payload;
  const timeout=Math.max(20,Math.min(600,Number(timeoutSeconds)||this.config.timeoutSeconds));
  const response=await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{
    this.pending.delete(id);
    reject(Error('VOICE_SYNTHESIS_TIMEOUT'));
   },timeout*1000);
   this.pending.set(id,{resolve,reject,timer});
   try{
    this.child.stdin.write(JSON.stringify({id,output,...wirePayload})+'\n');
   }catch{
    clearTimeout(timer);this.pending.delete(id);reject(Error('VOICE_WORKER_WRITE_FAILED'));
   }
  });
  if(!response.file||!fs.existsSync(response.file)||fs.statSync(response.file).size<=44)throw Error('VOICE_OUTPUT_EMPTY');
  return response;
 }

 async #ensureReady(){
  if(this.ready&&this.child&&!this.child.killed)return this.lastReady;
  if(this.starting)return this.starting;
  this.starting=this.#start().finally(()=>{this.starting=null;});
  return this.starting;
 }

 async #start(){
  if(this.config.provider!=='qwen3-tts')throw Error('CUSTOM_VOICE_PROVIDER_UNSUPPORTED');
  if(!fs.existsSync(this.config.pythonPath))throw Error('VOICE_PYTHON_NOT_FOUND');
  if(!fs.existsSync(path.join(this.config.modelDir,'config.json')))throw Error('VOICE_MODEL_NOT_READY');
  if(!fs.existsSync(this.config.referenceAudio))throw Error('VOICE_REFERENCE_AUDIO_NOT_FOUND');
  const worker=path.join(HERE,'voice-worker.py');
  if(!fs.existsSync(worker))throw Error('VOICE_WORKER_NOT_FOUND');

  this.#cleanupOutputs();
  this.ready=false;this.lastReady=null;this.stderrTail='';
  const tempDir=path.join(this.config.cacheRoot,'temp');fs.mkdirSync(tempDir,{recursive:true});
  const child=this.child=spawn(this.config.pythonPath,[worker],{
   cwd:HERE,
   windowsHide:true,
   stdio:['pipe','pipe','pipe'],
   env:{
    ...process.env,
    HF_HOME:path.join(this.config.cacheRoot,'hf-cache'),
    TORCH_HOME:path.join(this.config.cacheRoot,'torch-cache'),
    PIP_CACHE_DIR:path.join(this.config.cacheRoot,'pip-cache'),
    TEMP:tempDir,TMP:tempDir,
    DFL_TTS_MODEL_DIR:this.config.modelDir,
    DFL_TTS_REF_AUDIO:this.config.referenceAudio,
    DFL_TTS_REF_TEXT:this.config.referenceText,
    DFL_TTS_SINGING_REF_AUDIO:this.config.singing.referenceAudio,
    DFL_TTS_SINGING_REF_TEXT:this.config.singing.referenceText,
    DFL_TTS_SINGING_X_VECTOR_ONLY:String(this.config.singing.xVectorOnly),
    DFL_TTS_LANGUAGE:this.config.language,
    DFL_TTS_DEVICE:this.config.device,
    DFL_TTS_DTYPE:this.config.dtype,
    DFL_TTS_X_VECTOR_ONLY:String(this.config.xVectorOnly),
    DFL_TTS_DO_SAMPLE:String(this.config.doSample),
    DFL_TTS_TEMPERATURE:String(this.config.temperature),
    DFL_TTS_TOP_P:String(this.config.topP),
    DFL_TTS_TOP_K:String(this.config.topK),
    DFL_TTS_REPETITION_PENALTY:String(this.config.repetitionPenalty),
    PYTHONIOENCODING:'utf-8',
   },
  });

  child.stderr.on('data',chunk=>{
   this.stderrTail=(this.stderrTail+chunk.toString('utf8')).slice(-8000);
  });
  child.on('error',()=>this.#failWorker(Error('VOICE_WORKER_START_FAILED')));
  child.on('exit',()=>this.#failWorker(Error('VOICE_WORKER_EXITED')));
  child.stdin.on('error',()=>{});
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  lines.on('line',line=>{
   let message;
   try{message=JSON.parse(line);}catch{return;}
   if(message.type==='ready'){
    this.ready=true;this.lastReady=message;
    return;
   }
   if(message.type==='fatal'){
    this.#failWorker(Error(`VOICE_WORKER_FATAL: ${message.error||'unknown'}`));
    return;
   }
   const pending=this.pending.get(String(message.id||''));
   if(!pending)return;
   clearTimeout(pending.timer);this.pending.delete(String(message.id));
   if(message.ok)return pending.resolve(message);
   pending.reject(Error(`VOICE_SYNTHESIS_FAILED: ${message.error||'unknown'}`));
  });

  return new Promise((resolve,reject)=>{
   const started=Date.now();
   const timer=setInterval(()=>{
    if(this.lastReady)return finish(null,this.lastReady);
    if(Date.now()-started>=this.config.startupTimeoutSeconds*1000){
     finish(Error('VOICE_WORKER_START_TIMEOUT'));
    }
   },100);
   const onExit=()=>finish(Error(`VOICE_WORKER_START_FAILED${this.stderrTail?`: ${this.stderrTail.slice(-800)}`:''}`));
   child.once('exit',onExit);
   const finish=(error,value)=>{
    clearInterval(timer);child.off('exit',onExit);
    error?reject(error):resolve(value);
   };
  });
 }

 #failWorker(error){
  this.ready=false;
  if(this.child&&!this.child.killed)try{this.child.kill();}catch{}
  this.child=null;this.starting=null;
  for(const pending of this.pending.values()){
   clearTimeout(pending.timer);pending.reject(error);
  }
  this.pending.clear();
 }

 #cleanupOutputs(){
  try{
   for(const name of fs.readdirSync(this.outputDir)){
    if(!/^[a-f0-9-]{36}\.wav$/.test(name))continue;
    const file=path.join(this.outputDir,name);
    if(Date.now()-fs.statSync(file).mtimeMs>86400000)try{fs.unlinkSync(file);}catch{}
   }
  }catch{}
 }

 close(){
  const child=this.child;
  this.#failWorker(Error('VOICE_SYNTHESIZER_CLOSED'));
  if(child&&!child.killed)try{child.kill();}catch{}
 }
}


export async function synthesizeLocalSpeech(text){
 const clean=typeof text==='string'?text.trim():'';
 if(!clean||clean.length>600)throw Error('VOICE_TEXT_INVALID');
 const directory=path.join(defaultRuntime,'speech-output');
 fs.mkdirSync(directory,{recursive:true});
 const file=path.join(directory,`${randomUUID()}.wav`);
 const script=`$ErrorActionPreference='Stop'; [Console]::InputEncoding=New-Object System.Text.UTF8Encoding; Add-Type -AssemblyName System.Speech; $p=[Console]::In.ReadToEnd()|ConvertFrom-Json; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; try { $v=$s.GetInstalledVoices()|Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like 'zh-*' }|Select-Object -First 1; if(-not $v){throw 'No Chinese voice'}; $s.SelectVoice($v.VoiceInfo.Name); $s.SetOutputToWaveFile($p.file); $s.Speak($p.text) } finally { $s.Dispose() }`;
 await new Promise((resolve,reject)=>{
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:['pipe','ignore','ignore']});
  const timer=setTimeout(()=>{child.kill();reject(Error('LOCAL_SPEECH_TIMEOUT'));},45000);
  child.once('error',()=>{clearTimeout(timer);reject(Error('LOCAL_SPEECH_UNAVAILABLE'));});
  child.once('exit',code=>{clearTimeout(timer);code===0?resolve():reject(Error('LOCAL_SPEECH_UNAVAILABLE'));});
  child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify({file,text:clean}));
 });
 if(!fs.existsSync(file)||fs.statSync(file).size<=44)throw Error('LOCAL_SPEECH_EMPTY');
 return file;
}
