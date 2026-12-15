import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export function coverVoiceSettings(cfg){
 const file=cfg.voiceOutput?.singing?.voiceCatalogFile||"./runtime/optional/DafeilongVoice/reference/voice-presets.json";
 const voices=JSON.parse(fs.readFileSync(file,'utf8')).voices.filter(v=>
  /^[a-z0-9-]{1,60}$/.test(v.id)&&fs.existsSync(v.referenceAudio));
 return {selected:cfg.voiceOutput?.singing?.coverVoice||'feiyu',
  pitchMode:'original',
   semitones:0,
  automaticPitch:{
   note:'翻唱默认保持原曲调性；不使用伴奏整体换调来迁就参考人声。'},
  voices:voices.map(({id,label,description})=>({id,label,description})),
  note:'这些选项是同一龙娘形象的不同参考采样。更改后用于下一个翻唱任务，进行中的任务保持原音色。'};
}

export function saveCoverVoice(root,bot,voiceId,options={}){
 if(typeof voiceId!=='string'||!coverVoiceSettings(bot.cfg).voices.some(v=>v.id===voiceId))throw Error('请选择可用的翻唱音色');
 if(options.semitones!==undefined&&(!Number.isInteger(options.semitones)||options.semitones!==0))
  throw Error('翻唱必须保持原调，不能再设置半音移调');
 const file=path.join(root,'config.json'),cfg=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));


 const pitchMode='original';
  const semitones=0;
 if(!Number.isInteger(semitones)||semitones<-12||semitones>12)throw Error('音区或半音设置不正确');
 cfg.voiceOutput.singing.coverVoice=voiceId;
 cfg.voiceOutput.singing.coverPitchMode=pitchMode;cfg.voiceOutput.singing.coverSemitones=semitones;
 const temp=file+'.'+randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify(cfg,null,2)+'\n');fs.renameSync(temp,file);
 bot.cfg.voiceOutput.singing.coverVoice=voiceId;
 Object.assign(bot.cfg.voiceOutput.singing,{coverPitchMode:pitchMode,coverSemitones:semitones});
 if(bot.extensions?.singingService?.config)Object.assign(bot.extensions.singingService.config,{coverVoice:voiceId,coverPitchMode:pitchMode,coverSemitones:semitones});
 return coverVoiceSettings(bot.cfg);
}
