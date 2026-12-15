import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';

const root='D:/AI/BreezeTTS';
const ref="./runtime/optional/DafeilongVoice/voice/references/segments/bili-01.wav";
const transcript='第一次见你的我。';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function findServer(dir){
 if(!fs.existsSync(dir))return null;
 for(const ent of fs.readdirSync(dir,{withFileTypes:true})){
  const p=path.join(dir,ent.name);
  if(ent.isFile()&&ent.name.toLowerCase()==='breeze-server.exe')return p;
  if(ent.isDirectory()){const found=findServer(p);if(found)return found;}
 }
 return null;
}
function wav(pcm){
 const h=Buffer.alloc(44);h.write('RIFF',0);h.writeUInt32LE(pcm.length+36,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);h.writeUInt32LE(24000,24);h.writeUInt32LE(48000,28);h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(pcm.length,40);return Buffer.concat([h,pcm]);
}
async function freePort(){return new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>resolve(port));});});}
export async function requestBreezeSpeech({url,text,instruction,reference,transcript,timeoutSeconds=180}){
 const description=String(instruction||'自然、轻松地说话。').replace(/[\r\n]+/g,' ').slice(0,200);
 const form=new FormData();form.set('text',text);form.set('instruction',description);form.set('ref_text',transcript);form.set('cfg_scale','2');form.set('ref_audio',new Blob([reference],{type:'audio/wav'}),'reference.wav');
 let response;
 try{response=await fetch(url,{method:'POST',body:form,signal:AbortSignal.timeout(timeoutSeconds*1000)});if(!response.ok)throw Error('BREEZE_HTTP_'+response.status);
  const pcm=Buffer.from(await response.arrayBuffer());if(pcm.length<1000||pcm.length%2)throw Error('BREEZE_OUTPUT_INVALID');return {pcm,duration:pcm.length/48000};
 }catch(e){throw Error('BREEZE_REQUEST_FAILED: '+e.message)}
}
export class BreezeVoiceSynthesizer{
 constructor(config={}){this.config=config;this.referenceAudio=config.breezeReferenceAudio||ref;this.referenceText=config.breezeReferenceText||transcript;this.child=null;this.ready=false;this.starting=null;this.serial=Promise.resolve();}
 status(){return {provider:'breeze-tts-2',ready:this.ready,referenceAudio:path.basename(this.referenceAudio),model:'breeze-tts-2-q8_0.gguf'};}
 async start(){
  if(this.ready&&this.child)return;
  if(this.starting)return this.starting;
  this.starting=this.#start().finally(()=>{this.starting=null});return this.starting;
 }
 async #start(){
  const exe=findServer(path.join(root,'runtime')),model=path.join(root,'breeze-tts-2-q8_0.gguf');
  if(!exe||!fs.existsSync(model)||fs.statSync(model).size!==3568844480)throw Error('BREEZE_NOT_INSTALLED');
  if(!fs.existsSync(this.referenceAudio))throw Error('BREEZE_REFERENCE_MISSING');
  this.port=await freePort();
  const child=this.child=spawn(exe,[model,'--host','127.0.0.1','--port',String(this.port)],{cwd:path.dirname(exe),windowsHide:true,stdio:['ignore','ignore','pipe']});
  let tail='';child.stderr.on('data',x=>{tail=(tail+x.toString()).slice(-1200)});let failed=false;
  child.on('error',()=>{failed=true});child.on('exit',()=>{failed=true;this.ready=false;if(this.child===child)this.child=null});
  const deadline=Date.now()+Math.max(30000,(Number(this.config.startupTimeoutSeconds)||300)*1000);
  while(Date.now()<deadline&&!failed){
   try{const r=await fetch(`http://127.0.0.1:${this.port}/health`,{signal:AbortSignal.timeout(1500)});if(r.ok&&this.child===child){this.ready=true;return}}catch{}
   await sleep(500);
  }
  this.close();throw Error('BREEZE_START_FAILED '+tail.slice(-300));
 }
 synthesize(text,options={}){return this.#enqueue(text,options,false)}
 synthesizeLong(text,options={}){return this.#enqueue(text,options,true)}
 #enqueue(text,options,long){const run=()=>this.#generate(text,options,long);const work=this.serial.then(run,run);this.serial=work.catch(()=>{});return work;}
 async #generate(text,options,long){
  if(!this.config.enabled)throw Error('CUSTOM_VOICE_DISABLED');
  const clean=typeof text==='string'?text.trim():'';const max=Number(long?this.config.longVoiceMaxChars:this.config.maxChars)||(long?4000:600);
  if(!clean||clean.length>max)throw Error('VOICE_TEXT_INVALID');
  await this.start();
  const {pcm,duration}=await requestBreezeSpeech({url:`http://127.0.0.1:${this.port}/v1/audio/speech`,text:clean,instruction:options.instruction,reference:fs.readFileSync(this.referenceAudio),transcript:this.referenceText,timeoutSeconds:Number(this.config.timeoutSeconds)||180});
  if(duration>(Number(this.config.longVoiceMaxSeconds)||300))throw Error('VOICE_TOO_LONG');
  const dir=this.config.outputDir||"./runtime/optional/DafeilongVoice/speech-output";fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,randomUUID()+'.wav');fs.writeFileSync(file,wav(pcm));
  return {file,provider:'breeze-tts-2',sampleRate:24000,durationSeconds:duration};
 }
 close(){this.ready=false;const child=this.child;this.child=null;if(child&&!child.killed)child.kill();}
}
