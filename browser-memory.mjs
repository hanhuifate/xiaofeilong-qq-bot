import fs from 'node:fs';
import path from 'node:path';
import {imageFinalStates} from './chatgpt-image.mjs';


export class BrowserMemory {
  constructor(owner,root,{now=Date.now,pause=ms=>new Promise(r=>setTimeout(r,ms))}={}) {
    this.owner=owner;this.now=now;this.pause=pause;this.file=path.join(root,'data','browser-memory-state.json');
    this.phase='awake';this.lastUsedAt=now();this.serial=Promise.resolve();
    try{const s=JSON.parse(fs.readFileSync(this.file,'utf8'));if(s.sleeping){this.phase='sleeping';this.lastUsedAt=s.lastUsedAt||now();}}catch{}
  }
  summary(){return {mode:this.owner.settings().browserMemoryMode||'balanced',idleMinutes:this.owner.settings().browserIdleMinutes||10,
    phase:this.phase,lastUsedAt:this.lastUsedAt};}
  persist(){fs.mkdirSync(path.dirname(this.file),{recursive:true});fs.writeFileSync(this.file+'.tmp',JSON.stringify({sleeping:this.phase==='sleeping',lastUsedAt:this.lastUsedAt}));fs.renameSync(this.file+'.tmp',this.file);}
  touch(){this.lastUsedAt=this.now();}
  sync(){this.owner.chatgpt.cdpWorker?.setSleeping(this.phase==='sleeping');}
  busy(){return this.owner.preparingImages>0||Object.values(this.owner.chatgpt.jobs).some(j=>!imageFinalStates.has(j.status))||this.owner.chatgpt.worker.generating===true;}
  exclusive(fn){const task=this.serial.catch(()=>{}).then(fn);this.serial=task.catch(()=>{});return task;}
  async maintain(){
    return this.exclusive(async()=>{
      const s=this.owner.settings();
      if(s.enabled===false||s.browserEnabled!==true)return {enabled:false,running:this.phase!=='sleeping'};
      if(this.busy())this.touch();
      if(!this.busy()&&s.browserMemoryMode!=='resident'&&this.now()-this.lastUsedAt>=(s.browserIdleMinutes||10)*60000)
        return this.hibernateNow();
      if(this.phase==='sleeping'&&!this.busy()&&s.browserMemoryMode!=='resident')return {enabled:true,running:false,sleeping:true};
      this.phase='awake';this.sync();
      return this.owner.manageChatGPTBrowser('Ensure');
    });
  }
  async hibernate(){return this.exclusive(()=>this.hibernateNow());}
  async hibernateNow(){
    if(this.busy())throw Error('图片仍在生成或等待处理，暂不能休眠');
    if(this.phase==='sleeping')return {enabled:true,running:false,sleeping:true};

    for(let i=0;this.owner.chatgpt.cdpWorker?.busy&&i<30;i++)await this.pause(100);
    if(this.owner.chatgpt.cdpWorker?.busy||this.busy())throw Error('浏览器正在处理任务，请稍后释放');
    this.owner.chatgpt.cdpWorker?.setSleeping(true);
    try {
      const result=await this.owner.manageChatGPTBrowser('IdleStop');
      if(result.running)throw Error('浏览器未能正常退出，已保留窗口');
      this.phase='sleeping';this.persist();
      return {...result,enabled:true,sleeping:true};
    }catch(error){this.owner.chatgpt.cdpWorker?.setSleeping(false);throw error;}
  }
  async wakeReady(){
    this.touch();
    if(this.phase!=='sleeping'&&this.owner.chatgpt.status().pageReady)return;
    if(this.waking)return this.waking;
    this.waking=this.exclusive(async()=>{
      this.phase='starting';this.owner.chatgpt.worker={...this.owner.chatgpt.worker,at:0,pageReady:false};
      this.owner.chatgpt.cdpWorker?.setSleeping(false);
      await this.owner.manageChatGPTBrowser('Ensure');
      void this.owner.chatgpt.cdpWorker?.tick();
      const deadline=this.now()+45000;
      while(this.now()<deadline){
        const state=this.owner.chatgpt.status();
        if(state.pageReady){this.phase='awake';this.touch();this.persist();return;}
        if(state.loginRequired||state.captchaRequired||state.quotaRequired){this.phase='awake';this.persist();return;}
        await this.pause(500);
      }
      this.phase='awake';this.persist();throw Error('CHATGPT_BROWSER_WAKE_TIMEOUT');
    }).finally(()=>{this.waking=null;});
    return this.waking;
  }
}
