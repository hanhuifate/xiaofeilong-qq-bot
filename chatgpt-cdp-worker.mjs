import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const finalStates=new Set(['completed','failed','cancelled','quota_exhausted','attention_required']);
const chatgptPage=url=>/^https:\/\/chatgpt\.com(?:\/|$)/.test(String(url||''));


export function pickChatGPTTarget(targets,{preferUrl=''}={}){
  const pages=(Array.isArray(targets)?targets:[]).filter(item=>
    item&&item.type==='page'&&item.webSocketDebuggerUrl&&chatgptPage(item.url));
  if(!pages.length)return {keep:null,close:[],count:0};
  const isRoot=page=>/^https:\/\/chatgpt\.com\/?$/.test(String(page.url));
  const score=page=>{
    let value=0;
    if(preferUrl&&String(page.url)===String(preferUrl))value+=100;

    if(isRoot(page))value+=10;
    return value;
  };
  const keep=pages.map((page,index)=>({page,index,score:score(page)}))
    .sort((a,b)=>b.score-a.score||a.index-b.index)[0].page;
  const close=pages.filter(page=>page!==keep&&isRoot(page)).map(page=>({id:page.id,url:page.url}));
  return {keep,close,count:pages.length};
}

function writeJson(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temporary=file+'.tmp';
  fs.writeFileSync(temporary,JSON.stringify(value,null,2));
  fs.renameSync(temporary,file);
}


export function pickGeneratedImage(page,{baselineImages=[],baselineTurns=0}={}){
  if(!page||page.generating)return null;
  const seen=new Set(baselineImages||[]);


  const galleryFresh=(page.galleryImages||[]).filter(url=>url&&!seen.has(url));
  if(galleryFresh.length)return {url:galleryFresh.at(-1),lastTurn:true};
  const grew=Number(page.assistantTurns||0)>Number(baselineTurns||0);
  if(!grew)return null;
  const fresh=(page.lastTurnImages||[]).filter(url=>url&&!seen.has(url));
  if(!fresh.length)return null;

  return {url:fresh.at(-1),lastTurn:true};
}

export class ChatGPTCDPWorker {
  constructor(service,{root,port=9229}={}){
    this.service=service;
    this.port=Number(port)||9229;
    this.file=path.join(root,'data','chatgpt-cdp-worker.json');
    this.closed=false;
    this.busy=false;
    this.ws=null;
    this.pending=new Map();
    this.nextId=0;
    this.state=this.#readState();
    this.tabInfo={count:0,closed:0};
  }

  #readState(){
    try{
      const value=JSON.parse(fs.readFileSync(this.file,'utf8'));
      if(/^[a-zA-Z0-9-]{16,80}$/.test(String(value?.clientId||''))){
        return {clientId:value.clientId,active:value.active||null};
      }
    }catch{}
    return {clientId:`cdp-worker-${randomBytes(16).toString('hex')}`,active:null};
  }

  #persist(){writeJson(this.file,this.state);}

  start(){
    if(this.timer)return;
    this.timer=setInterval(()=>void this.tick(),5000);
    this.timer.unref?.();
    void this.tick();
  }

  close(){
    this.closed=true;
    clearInterval(this.timer);
    this.timer=null;
    try{this.ws?.close();}catch{}
    this.ws=null;
    for(const item of this.pending.values()){
      clearTimeout(item.timer);
      item.reject(Error('CDP_WORKER_CLOSED'));
    }
    this.pending.clear();
  }
  setSleeping(value){
    this.sleeping=!!value;
    if(this.sleeping){try{this.ws?.close();}catch{}this.ws=null;this.service.worker={...this.service.worker,at:0,pageReady:false};}
  }

  async tick(){
    if(this.closed||this.busy||this.sleeping)return;
    this.busy=true;
    try{await this.#run();}
    catch(error){
      this.service.worker={
        ...(this.service.worker||{}),
        at:Date.now(),
        pageReady:false,
        clientId:this.state.clientId,
        version:'cdp-1.0.0',
        lastCdpError:String(error?.message||'CDP_WORKER_FAILED').slice(0,120),
      };
    }finally{this.busy=false;}
  }

  async #run(){
    await this.#connect();
    let page=await this.#inspect();
    this.service.worker={
      at:Date.now(),
      pageReady:page.pageReady===true,
      quotaRequired:page.quotaRequired===true,
      loginRequired:page.loginRequired===true,
      captchaRequired:page.captchaRequired===true,
      clientId:this.state.clientId,
      version:'cdp-1.0.0',
      generating:page.generating===true,
      imageDetected:!!page.image,
      assistantTurns:page.assistantTurns||0,
      imageCandidates:page.imageCandidates||0,
      tabs:this.tabInfo.count,
      closedTabs:this.tabInfo.closed,
    };

    const job=this.service.claim(this.state.clientId);
    if(!job){
      if(this.state.active){this.state.active=null;this.#persist();}
      return;
    }

    if(this.state.active&&this.state.active.id!==job.id){
      const previous=this.service.jobs[this.state.active.id];
      if(previous&&!finalStates.has(previous.status)){
        await this.#patch({...this.state.active,lease:previous.lease},'attention_required',{error:'WORKER_ACTIVE_JOB_CHANGED'});
      }
      this.state.active=null;this.#persist();
    }

    if(!this.state.active){
      if(job.status!=='opening'){
        await this.#patch(job,'attention_required',{error:'WORKER_RECOVERY_NEEDS_EXISTING_TAB'});
        return;
      }
      this.state.active={id:job.id,lease:job.lease,attempted:false,conversationUrl:''};
      this.#persist();
      await this.#navigate('https://chatgpt.com/');
      page=await this.#waitFor(async()=>{
        const value=await this.#inspect();
        return value.pageReady&&value.fresh?value:null;
      },30000);
      if(!page){
        await this.#patch(job,'attention_required',{error:'PAGE_NOT_FRESH'});
        return;
      }
    }

    if(job.conversationUrl&&page.conversationUrl!==job.conversationUrl){
      await this.#navigate(job.conversationUrl);
      page=await this.#waitFor(async()=>{
        const value=await this.#inspect();
        return value.pageReady?value:null;
      },45000);
      if(!page)return;
    }

    if(page.captchaRequired){await this.#patch(job,'captcha_required');return;}
    if(page.loginRequired){await this.#patch(job,'login_required');return;}
    if(!page.pageReady)return;

    if(page.conversationUrl&&!job.conversationUrl){
      await this.#patch(job,'running',{conversationUrl:page.conversationUrl});
      job.conversationUrl=page.conversationUrl;
      this.state.active.conversationUrl=page.conversationUrl;
      this.#persist();
    }

    if(!this.state.active.attempted){
      if(job.status!=='opening'||!page.fresh){
        await this.#patch(job,'attention_required',{error:'PAGE_NOT_FRESH'});
        return;
      }
      this.state.active.attempted=true;


      this.state.active.baselineTurns=Number(page.assistantTurns||0);
      this.state.active.baselineImages=(page.imageUrls||[]).slice(0,40);
      this.#persist();
      await this.#patch(job,'submitting');
      let result;
      try{result=await this.#submit(job.prompt,job.ratio);}
      catch{}
      if(!result?.ok){
        await this.#patch(job,'attention_required',{error:result?.error||'SUBMISSION_UNCERTAIN'});
      }
      return;
    }

    if(page.quotaRequired){await this.#patch(job,'quota_exhausted');return;}
    if(page.refused&&!page.image){await this.#patch(job,'failed',{error:'REQUEST_NOT_GENERATED'});return;}


    const baselineImages=this.state.active?.baselineImages||[];
    const baselineTurns=Number(this.state.active?.baselineTurns||0);
    const chosen=pickGeneratedImage(page,{baselineImages,baselineTurns});
    if(!chosen){

      if(page.image&&!new Set(baselineImages).has(page.image.url))
        this.service.worker={...(this.service.worker||{}),lastPickSkipped:'IMAGE_NOT_IN_THIS_TURN'};
      return;
    }
    const imageRef=chosen;

    const signature=`${imageRef.url}`;
    if(this.state.active.imageSignature!==signature){
      this.state.active.imageSignature=signature;
      this.state.active.imageSince=Date.now();
      this.#persist();
      return;
    }
    if(Date.now()-Number(this.state.active.imageSince||0)<15000)return;

    const conversationUrl=job.conversationUrl||page.conversationUrl;
    if(!/^https:\/\/chatgpt\.com\/c\/[a-f0-9-]{36}$/.test(String(conversationUrl||'')))return;
    await this.#patch(job,'downloading',{conversationUrl});
    const image=await this.#readImage(imageRef.url);
    await this.service.acceptImage({
      id:job.id,
      clientId:this.state.clientId,
      lease:job.lease,
      base64:image.base64,
    });
    this.state.active=null;
    this.#persist();
  }

  async #patch(job,status,extra={}){
    try{
      const result=await this.service.updateJob({
        id:job.id,
        clientId:this.state.clientId,
        lease:job.lease,
        status,
        ...extra,
      });
      if(finalStates.has(status)&&this.state.active?.id===job.id){
        this.state.active=null;
        this.#persist();
      }
      return result;
    }catch{return null;}
  }

  async #connect(){
    if(this.ws?.readyState===WebSocket.OPEN)return;
    const targets=await (await fetch(`http://127.0.0.1:${this.port}/json/list`,{
      signal:AbortSignal.timeout(3000),
    })).json();
    const picked=pickChatGPTTarget(targets,{preferUrl:this.state.active?.conversationUrl||''});
    const page=picked.keep;
    if(!page?.webSocketDebuggerUrl)throw Error('CHATGPT_CDP_PAGE_NOT_FOUND');
    this.tabInfo={count:picked.count,closed:0};

    if(picked.close.length&&!this.state.active){
      const closed=await this.#closeTabs(picked.close);
      this.tabInfo={count:Math.max(1,picked.count-closed),closed};
    }
    const ws=this.ws=new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('CHATGPT_CDP_CONNECT_TIMEOUT')),6000);
      ws.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});
      ws.addEventListener('error',()=>{clearTimeout(timer);reject(Error('CHATGPT_CDP_CONNECT_FAILED'));},{once:true});
    });
    ws.addEventListener('message',event=>{
      let message;
      try{message=JSON.parse(String(event.data));}catch{return;}
      if(message.id===undefined)return;
      const pending=this.pending.get(message.id);
      if(!pending)return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      message.error?pending.reject(Error('CHATGPT_CDP_COMMAND_FAILED')):pending.resolve(message.result||{});
    });
    ws.addEventListener('close',()=>{
      if(this.ws===ws)this.ws=null;
      for(const pending of this.pending.values()){
        clearTimeout(pending.timer);
        pending.reject(Error('CHATGPT_CDP_CLOSED'));
      }
      this.pending.clear();
    });
    await this.#call('Runtime.enable');
    await this.#call('Page.enable');
  }


  async #closeTabs(tabs){
    let closed=0;
    for(const tab of tabs){
      try{
        const response=await fetch(`http://127.0.0.1:${this.port}/json/close/${encodeURIComponent(tab.id)}`,
          {signal:AbortSignal.timeout(3000)});
        if(response.ok)closed++;
      }catch{}
    }
    return closed;
  }

  #call(method,params={}){
    if(this.ws?.readyState!==WebSocket.OPEN)return Promise.reject(Error('CHATGPT_CDP_OFFLINE'));
    return new Promise((resolve,reject)=>{
      const id=++this.nextId;
      const timer=setTimeout(()=>{
        this.pending.delete(id);
        reject(Error('CHATGPT_CDP_TIMEOUT'));
      },30000);
      this.pending.set(id,{resolve,reject,timer});
      this.ws.send(JSON.stringify({id,method,params}));
    });
  }

  async #evaluate(expression,awaitPromise=false){
    const result=await this.#call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise});
    if(result.exceptionDetails)throw Error('CHATGPT_PAGE_EVALUATION_FAILED');
    return result.result?.value;
  }

  async #inspect(){
    const expression=`(()=>{
      const visible=e=>!!e&&e.getClientRects().length>0;
      const composer=[...document.querySelectorAll('#prompt-textarea,[role="textbox"][contenteditable="true"],textarea')].find(visible);
      const text=document.body?.innerText||'';
      const loginRequired=[...document.querySelectorAll('button,[role="button"]')].some(e=>visible(e)&&/^\\s*(Log in|Sign in|登录|登陆)\\s*$/i.test((e.getAttribute('aria-label')||'')+' '+(e.innerText||'')))||/^\\/(auth|login)(\\/|$)/.test(location.pathname);
      const captchaRequired=/Verify you are human|确认您是真人|验证您是人类/i.test(text);
      const assistants=[...document.querySelectorAll('[data-message-author-role="assistant"],article[data-turn="assistant"]')];
      const last=assistants.at(-1),turn=last?.closest('article')||last;
      const allowed=value=>{try{const u=new URL(value,location.href);return u.protocol==='https:'&&(u.hostname==='chatgpt.com'||u.hostname.endsWith('.oaiusercontent.com'))||u.protocol==='blob:'&&u.origin===location.origin||/^data:image\\/(?:png|jpeg|webp|avif);base64,/i.test(value);}catch{return false;}};
      const candidates=[...new Set([...(turn?.querySelectorAll('img')||[]),...document.querySelectorAll('main img')])].filter(img=>!img.closest('[data-message-author-role="user"],article[data-turn="user"]'));
      const generated=candidates.filter(img=>visible(img)&&img.complete&&img.naturalWidth>=512&&img.naturalHeight>=512&&allowed(img.currentSrc||img.src));
      /**
       * 只管"这一轮"的图 —— 位置不能当因果。
       *
       * 上面按「.at(-1)」取最后一张，等于"页面上位置最靠后的那张图"。
       * 专用浏览器里同时开着别的页面/对话时，靠后的那张可能是别人的照片
       * （11-01 事故就是这么把一张笔记本照片发进群的）。所以这里把
       * "哪张图在第几条回答里、是不是最后一条回答"一并交出去，
       * 由调用方按**基线 + 归属**判断，而不是按位置。
       */
      const turnOf=img=>{const a=img.closest('[data-message-author-role="assistant"],article[data-turn="assistant"]');return a?(assistants.indexOf(a)>=0?assistants.indexOf(a):-1):-1;};
      const inLastTurn=img=>{if(!last)return false;const a=img.closest('[data-message-author-role="assistant"],article[data-turn="assistant"]');return !!a&&a===last;};
      const imageUrls=generated.map(img=>img.currentSrc||img.src).slice(0,40);
      const image=generated.at(-1);
      /*
       * 归属判据的第二套：按"生图画廊"认，而不是按"第几条回答"。
       *
       * 2026-11-06 18:40 起这套页面里已经没有 [data-message-author-role]
       * 和 article[data-turn] 了（实测 assistantTurns 恒为 0），按轮数判断
       * "这轮到底长没长出新东西"会永远为假 —— 图都画出来了还一直等。
       * 页面留下的稳定标记是 [data-testid="generated-image-gallery"]（里面每张
       * 是 button[data-testid="generated-image-preview"]，aria-label 形如
       * "已生成图像 1"）。这个 testid 只出现在 AI 画的图上，用户上传的照片
       * 不在里面，所以它比"页面上最后一张图"更能说明归属。
       */
      const galleryImgs=[...document.querySelectorAll('[data-testid="generated-image-gallery"] img')];
      const generatedImages=galleryImgs.filter(img=>visible(img)&&img.complete&&allowed(img.currentSrc||img.src))
        .map(img=>img.currentSrc||img.src).slice(0,40);
      const stop=[...document.querySelectorAll('button,[role="button"]')].some(e=>visible(e)&&/Stop generating|停止生成|停止流式传输/i.test((e.getAttribute('aria-label')||'')+' '+(e.innerText||'')));
      const conversationUrl=/^\\/c\\/[a-f0-9-]{36}$/.test(location.pathname)?location.origin+location.pathname:'';
      const composerText=(composer?.innerText||composer?.value||'').trim();
      return {pageReady:!!composer&&!loginRequired&&!captchaRequired,loginRequired,captchaRequired,
        fresh:location.pathname==='/'&&!document.querySelector('[data-message-author-role]')&&!composerText,
        conversationUrl,generating:stop,assistantTurns:assistants.length,imageCandidates:candidates.length,
        quotaRequired:/image generation limit|reached.*image.*limit|图片生成.*(?:上限|限额)|生图.*额度不足/i.test((last?.innerText||'').slice(-1000)),
        refused:!image&&/I (?:can't|cannot) (?:help|generate)|无法生成这张|不能生成这类/i.test((last?.innerText||'').slice(-1000)),
        imageUrls,lastTurnImages:generated.filter(inLastTurn).map(img=>img.currentSrc||img.src).slice(0,20),
        galleryImages:generatedImages,
        imageIndex:generated.length?turnOf(image):-1,
        image:image?{url:image.currentSrc||image.src,width:image.naturalWidth,height:image.naturalHeight,
          lastTurn:inLastTurn(image),turnIndex:turnOf(image)}:null};
    })()`;
    return await this.#evaluate(expression)||{pageReady:false};
  }

  async #navigate(url){
    if(!/^https:\/\/chatgpt\.com(?:\/|$)/.test(url))throw Error('CHATGPT_URL_INVALID');
    await this.#call('Page.navigate',{url});
  }

  async #waitFor(work,timeoutMs){
    const deadline=Date.now()+timeoutMs;
    while(!this.closed&&Date.now()<deadline){
      try{const value=await work();if(value)return value;}catch{}
      await pause(500);
    }
    return null;
  }

  async #submit(prompt,ratio){
    const full=String(prompt).trim()+'\n请直接生成一张新图片，不要搜索已有图片或只给提示词。画面比例 '+ratio+'。';
    const focused=await this.#evaluate(`(()=>{const b=[...document.querySelectorAll('#prompt-textarea,[role="textbox"][contenteditable="true"],textarea')].find(e=>e.getClientRects().length>0);if(!b)return false;b.focus();return true;})()`);
    if(!focused)return {ok:false,error:'COMPOSER_NOT_FOUND'};
    await this.#call('Input.insertText',{text:full});
    await pause(600);
    const ready=await this.#waitFor(async()=>{
      const value=await this.#evaluate(`(()=>{const b=[...document.querySelectorAll('#prompt-textarea,[role="textbox"][contenteditable="true"],textarea')].find(e=>e.getClientRects().length>0);const send=[...document.querySelectorAll('button,[role="button"]')].find(e=>e.getClientRects().length>0&&!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&(/^(?:发送|Send prompt|Send message)$/i.test(e.getAttribute('aria-label')||'')||e.getAttribute('data-testid')==='send-button'));return {text:(b?.innerText||b?.value||'').trim(),send:!!send};})()`);
      return value?.send&&value.text.includes(String(prompt).trim())?value:null;
    },8000);
    if(!ready){


      for(const type of ['keyDown','keyUp'])await this.#call('Input.dispatchKeyEvent',
        {type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
      const sent=await this.#waitFor(async()=>{
        const text=await this.#evaluate(`(()=>{const b=[...document.querySelectorAll('#prompt-textarea,[role="textbox"][contenteditable="true"],textarea')].find(e=>e.getClientRects().length>0);return (b?.innerText||b?.value||'').trim();})()`);
        return text?null:true;
      },6000);
      if(sent)return {ok:true};
      return {ok:false,error:'SEND_CONTROL_UNAVAILABLE'};
    }
    await this.#evaluate(`(()=>{const send=[...document.querySelectorAll('button,[role="button"]')].find(e=>e.getClientRects().length>0&&!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&(/^(?:发送|Send prompt|Send message)$/i.test(e.getAttribute('aria-label')||'')||e.getAttribute('data-testid')==='send-button'));if(!send)return false;send.click();return true;})()`);
    return {ok:true};
  }

  async #readImage(url){
    const expression=`(async()=>{const r=await fetch(${JSON.stringify(url)},{credentials:'include',signal:AbortSignal.timeout(90000)});if(!r.ok)throw new Error('IMAGE_HTTP_'+r.status);const b=await r.arrayBuffer();const u=new Uint8Array(b);if(u.length>32*1024*1024)throw new Error('IMAGE_TOO_LARGE');let s='';for(let i=0;i<u.length;i+=32768)s+=String.fromCharCode(...u.subarray(i,i+32768));return {base64:btoa(s),size:u.length,type:r.headers.get('content-type')||''};})()`;
    const value=await this.#evaluate(expression,true);
    if(!value?.base64||!/^image\/(?:png|jpeg|webp)$/i.test(value.type||''))throw Error('IMAGE_READ_FAILED');
    return value;
  }
}
