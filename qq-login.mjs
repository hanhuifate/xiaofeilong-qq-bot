import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const clean=value=>String(value||'').replace(/https?:\/\/\S+/g,'[链接已隐藏]').replace(/(?:token|password|credential)\s*[:=]\s*\S+/gi,'凭据已隐藏').slice(0,220);
const expired=text=>/登录.{0,8}失效|身份.{0,8}失效|请.{0,5}重新登录|异地登录|安全验证|验证码|新设备|KickedOffLine/i.test(text||'');
const error=message=>new Error(clean(message));


export class NapCatLoginClient {
  constructor(root,{fetch:request=globalThis.fetch,now=Date.now}={}){this.root=root;this.fetch=request;this.now=now;}
  async authenticate(){
    if(this.credential&&this.now()<this.credentialUntil)return this.credential;
    if(this.authPending)return this.authPending;
    const pending=(async()=>{
      const settings=JSON.parse(fs.readFileSync(path.join(this.root,'runtime/napcat/config/webui.json'),'utf8').replace(/^\uFEFF/,''));
      if(!settings.token||!Number.isInteger(settings.port)||settings.port<1||settings.port>65535)throw error('QQ 登录服务配置无效');
      this.base=`http://127.0.0.1:${settings.port}/api`;
      const hash=createHash('sha256').update(settings.token+'.napcat').digest('hex');
      const response=await this.fetch(this.base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({hash}),signal:AbortSignal.timeout(5000)});
      const value=await response.json();
      if(value.data?.require2FA)throw error('NapCat 管理页需要二步认证，请先在原管理页验证');
      if(!response.ok||value.code!==0||!value.data?.Credential)throw error('QQ 网页管理认证失败');
      this.credential=value.data.Credential;this.credentialUntil=this.now()+45*60000;return this.credential;
    })();
    this.authPending=pending;
    try{return await pending;}finally{if(this.authPending===pending)this.authPending=null;}
  }
  async request(route,body={},retry=true){
    const credential=await this.authenticate();
    const response=await this.fetch(this.base+route,{method:'POST',headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(6000)});
    const value=await response.json();
    if(retry&&(response.status===401||response.status===403||value.code!==0&&/Unauthorized|credential.*expir/i.test(value.message||value.msg||''))){
      this.credential=null;return this.request(route,body,false);
    }
    if(!response.ok||value.code!==0)throw error(value.message||value.msg||'QQ 登录服务暂时不可用');
    return value.data;
  }
}


export class QQLoginManager {
  constructor(root,cfg,{client=new NapCatLoginClient(root),now=Date.now,runtime=()=>({}),onChange=()=>{}}={}){
    this.root=root;this.cfg=cfg;this.client=client;this.now=now;this.runtime=runtime;this.onChange=onChange;
    this.file=path.join(root,'data/qq-login-recovery.json');this.records={version:1,accounts:{}};
    try{this.records=JSON.parse(fs.readFileSync(this.file,'utf8').replace(/^\uFEFF/,''));if(this.records.version!==1||!this.records.accounts)throw error('无效记录');}
    catch(e){if(e.code!=='ENOENT')this.stateInvalid=true;}
    this.state={enabled:!this.stateInvalid,phase:'',phaseSince:0,outageSince:0,quickAttempts:0,restarts:0,lastActionAt:0,lastQrRefreshAt:0,manual:false,...this.records.accounts?.[cfg.botQQ]};
    if(this.stateInvalid)this.state.enabled=false;
  }
  save(){
    this.records.accounts||={};this.records.accounts[this.cfg.botQQ]=this.state;
    fs.mkdirSync(path.dirname(this.file),{recursive:true});const temp=this.file+'.'+randomUUID()+'.tmp';
    fs.writeFileSync(temp,JSON.stringify(this.records,null,2));fs.renameSync(temp,this.file);
  }
  paused(){
    try{return JSON.parse(fs.readFileSync(path.join(this.root,'data/qq-risk-state.json'),'utf8').replace(/^\uFEFF/,'')).paused!==false;}
    catch(e){return e.code!=='ENOENT';}
  }
  async status({force=false}={}){
    if(this.probing)return this.probing;
    if(!force&&this.cached&&this.now()-this.cacheAt<2000)return this.cached;
    const pending=this.read();this.probing=pending;
    try{this.cached=await pending;this.cacheAt=this.now();this.onChange(this.cached);return this.cached;}
    finally{if(this.probing===pending)this.probing=null;}
  }
  async read(){
    const now=this.now(),runtime=this.runtime(),previousManual=this.state.manual,base={account:String(this.cfg.botQQ),name:this.cfg.persona?.name||'小肥龙',checkedAt:new Date(now).toISOString(),bridgeReady:!!runtime.ready,qqOnline:false,coreReady:false,manualRequired:false,qr:{available:false}};
    let kind,description,native={};
    if(this.paused()){kind='paused';description='已启用 QQ 风控暂停，请先完成官方验证并在面板解除暂停。';}
    else try{
      native=await this.client.request('/QQLogin/CheckLoginStatus');
      if(!native||typeof native.isLogin!=='boolean')throw error('QQ 登录服务返回了无效状态');
      if(native.isLogin&&native.coreReady){
        const info=await this.client.request('/QQLogin/GetQQLoginInfo');
        if(String(info?.uin)!==String(this.cfg.botQQ)){kind='wrong_account';description='已登录的账号与机器人配置不一致，请在账号管理中核对。';}
        else{base.qqOnline=true;base.coreReady=true;kind=runtime.ready?'online':'connecting_adapter';description=runtime.ready?'QQ 已在线，机器人接入正常。':'QQ 已登录，正在连接机器人接口。';}
      }else if(native.loginPhase==='initializing'||native.qrLoginAccepted){kind='initializing';description='手机授权已接受，正在初始化 NapCat；此时无需重复扫码。';}
      else if(native.loginPhase==='qrcode_scanned'){kind='confirm_phone';description='二维码已扫描，等待手机确认或安全验证。';}
      else if(/qrcode/.test(native.loginPhase||'')||native.qrcodeurl){kind='need_scan';description='旧登录态未能恢复，请用机器人账号的手机 QQ 扫码确认。';base.manualRequired=true;}
      else{kind='reconnecting';description='QQ 连接中断，正在等待网络恢复。';}
      if(expired(native.loginError)){base.manualRequired=true;this.state.manual=true;description='QQ 已拒绝旧登录态，需要本人重新扫码或完成安全验证。';}
      if(native.loginError)base.error=clean(native.loginError);


      if(base.qqOnline&&runtime.intake?.degraded){
        kind='packet_unavailable';
        description='账号已登录，但 QQ 消息通道没有建立，因此收不到任何消息；扫码不会改变这一点，需要重启 QQ 协议组件。';
        base.error=base.error||'MESSAGE_PATH_UNAVAILABLE';
      }
    }catch(e){
      kind='unavailable';description='QQ 登录组件暂时不可达，正在等待组件恢复。';base.error=clean(e.message);
      if(runtime.qqOnline===true&&Date.parse(runtime.heartbeatAt||'')>now-45000){base.qqOnline=true;description='QQ 心跳仍在线，网页登录组件暂时不可达。';}
    }
    let changed=false;
    if(this.state.phase!==kind){this.state.phase=kind;this.state.phaseSince=now;changed=true;}
    if(base.qqOnline){
      if(this.state.outageSince||this.state.quickAttempts||this.state.restarts||this.state.manual){Object.assign(this.state,{outageSince:0,quickAttempts:0,restarts:0,manual:false});changed=true;}
    }else if(!this.state.outageSince){this.state.outageSince=now;changed=true;}
    if((changed||previousManual!==this.state.manual)&&!this.stateInvalid)this.save();


    if(this.state.manual&&!base.qqOnline&&!['initializing','confirm_phone'].includes(kind)){
      base.manualRequired=true;
      if(kind==='reconnecting')description='旧登录态无法自动恢复，需要手机重新授权。';
    }
    if(kind==='initializing'&&now-this.state.phaseSince>=90000){
      description=this.state.restarts?'组件已恢复一次，但初始化仍未完成，请检查本机接入状态。':'QQ 授权已接受，但 NapCat 初始化超时；将限次恢复组件。';
      if(this.state.restarts)base.manualRequired=true;
    }
    if(kind==='need_scan')try{
      const file=path.join(this.root,'runtime/napcat/cache/qrcode.png'),stat=fs.statSync(file);


      if(stat.size>8&&stat.size<=1024*1024&&now-stat.mtimeMs<600000)base.qr={available:true,version:String(stat.mtimeMs),updatedAt:stat.mtime.toISOString()};
    }catch{}
    return {...base,state:kind,description,phaseSince:new Date(this.state.phaseSince||now).toISOString(),nativePhase:native.loginPhase||'',
      recovery:{enabled:!!this.state.enabled&&!this.stateInvalid,quickAttempts:this.state.quickAttempts,restarts:this.state.restarts,lastAction:this.state.lastAction||'',lastActionAt:this.state.lastActionAt?new Date(this.state.lastActionAt).toISOString():null,inProgress:!!this.acting,stateInvalid:!!this.stateInvalid}};
  }
  async tick(){
    if(this.ticking)return;this.ticking=true;
    try{
      const view=await this.status({force:true});
      if(!this.state.enabled||this.stateInvalid||view.qqOnline||view.manualRequired||['paused','wrong_account','confirm_phone','need_scan','unavailable'].includes(view.state))return;
      if(view.state==='initializing'&&this.now()-this.state.phaseSince>=90000&&!this.state.restarts)await this.act('restart',{},true);
      else if(view.state==='reconnecting'&&this.now()-this.state.outageSince>=60000){
        if(!this.state.quickAttempts)await this.act('recover',{},true);
        else if(!this.state.restarts&&this.now()-this.state.lastActionAt>=90000)await this.act('restart',{},true);
      }
    }finally{this.ticking=false;}
  }
  async act(action,body={},automatic=false){
    if(!['recover','restart','refresh','set-auto','relogin','password-login','phone-login'].includes(action))throw error('请选择明确的登录操作');
    if(this.acting)return this.acting;
    const pending=this.perform(action,body,automatic);this.acting=pending;
    try{return await pending;}finally{if(this.acting===pending)this.acting=null;this.cached=null;}
  }
  async perform(action,body,automatic){
    if(this.paused())throw error('QQ 风控暂停中，登录和重连已阻止');
    if(this.stateInvalid)throw error('自动恢复记录损坏，请先在本机检查记录');
    if(action==='set-auto'){
      if(typeof body.enabled!=='boolean')throw error('自动恢复开关无效');
      this.state.enabled=body.enabled;this.save();return {ok:true,message:body.enabled?'已开启限次自动恢复。':'已关闭自动恢复，状态检查继续运行。'};
    }
    const view=await this.status({force:true}),now=this.now();
    if(action==='password-login'||action==='phone-login')return this.credentialLogin(action,body,view,now);
    if(action==='relogin'){


      if(view.qqOnline&&view.state!=='packet_unavailable')return {ok:true,message:'QQ 已在线且消息通道正常，无需重新登录。'};
      if(!view.qqOnline&&view.state==='need_scan')return {ok:true,message:'当前正在等待扫码，请直接扫描页面上的二维码。'};
      if(view.state==='confirm_phone'||view.state==='initializing')return {ok:true,message:view.description};
      if(this.state.lastActionAt&&now-this.state.lastActionAt<60000)throw error('恢复操作正在冷却，请稍后查看状态');
      if(this.state.lastRestartAt&&now-this.state.lastRestartAt<300000)throw error('组件刚重启过，请等消息通道恢复后再试');
      this.state.lastActionAt=now;this.state.lastAction=action;this.state.lastRestartAt=now;this.state.restarts++;
      this.save();
      await this.client.request('/QQLogin/RestartNapCat');
      return {ok:true,message:'已请求重启 QQ 协议组件，登录态保留；重建期间如果 QQ 要求重新登录，本页会出现二维码。'};
    }
    if(view.qqOnline)return {ok:true,message:'QQ 已在线，无需重新登录。'};
    if(view.state==='wrong_account')throw error('请先核对登录账号');
    if(view.state==='confirm_phone'||view.state==='initializing'&&now-this.state.phaseSince<90000)return {ok:true,message:view.description};
    if(action==='refresh'){
      if(view.state!=='need_scan')return {ok:true,message:'当前不在等待扫码阶段，请先查看状态。'};
      if(this.state.lastQrRefreshAt&&now-this.state.lastQrRefreshAt<30000)throw error('二维码刚刷新过，请稍后再试');
      this.state.lastQrRefreshAt=now;this.save();await this.client.request('/QQLogin/RefreshQRcode');
      return {ok:true,message:'已请求新二维码，页面会自动更新。'};
    }
    if(action==='recover'&&(view.manualRequired||this.state.manual))return {ok:true,message:'QQ 需要本人重新授权，请扫描当前二维码；不会反复尝试旧凭据。'};
    if(this.state.lastActionAt&&now-this.state.lastActionAt<60000)throw error('恢复操作正在冷却，请稍后查看状态');
    if(action==='recover'&&this.state.quickAttempts)return {ok:true,message:'已尝试过快速登录，请等待状态更新或扫码。'};
    if(action==='restart'&&(automatic&&this.state.restarts||this.state.lastRestartAt&&now-this.state.lastRestartAt<300000))return {ok:true,message:'组件已恢复过一次，请等待或扫码，暂不重复重启。'};
    this.state.lastActionAt=now;this.state.lastAction=action;
    if(action==='recover')this.state.quickAttempts++;
    else{this.state.restarts++;this.state.lastRestartAt=now;this.state.phaseSince=now;}
    this.save();
    try{
      if(action==='recover')await this.client.request('/QQLogin/SetQuickLogin',{uin:String(this.cfg.botQQ)});
      else await this.client.request('/QQLogin/RestartNapCat');
      return {ok:true,message:action==='recover'?'已提交一次快速重连，等接口确认在线后才算恢复。':'已请求恢复 NapCat 工作进程，原账号数据保留。'};
    }catch(e){
      if(expired(e.message)){this.state.manual=true;this.save();return {ok:true,message:'QQ 已拒绝旧登录态，需要手机重新授权。'};}
      throw error(e.message);
    }
  }


  async credentialLogin(action,body,view,now){
    if(view.qqOnline&&view.state!=='packet_unavailable')throw error('QQ 已在线，无需登录；要换号请先在本机退出当前登录');
    if(view.state==='confirm_phone'||view.state==='initializing')throw error('登录正在处理中，请等待手机确认或初始化完成');
    const phone=action==='phone-login';
    const account=String(body.account??'').trim(),password=String(body.password??'');
    if(phone){if(!/^1[3-9]\d{9}$/.test(account))throw error('手机号格式不正确');}
    else if(!/^\d{5,12}$/.test(account))throw error('QQ 号格式不正确');
    else if(account!==String(this.cfg.botQQ))throw error('只能登录机器人账号 '+this.cfg.botQQ+'；换号请先在本机退出当前登录');
    if(!password||password.length>128)throw error('密码不能为空或过长');
    const attempts=(this.state.loginAttempts||[]).filter(at=>now-at<600000);
    if(this.state.loginLockedUntil&&now<this.state.loginLockedUntil)throw error('登录已暂时锁定，请稍后再试');
    if(attempts.length>=5)throw error('尝试次数过多，请 10 分钟后再试');
    attempts.push(now);
    const passwordMd5=createHash('md5').update(password).digest('hex');
    let result;
    try{result=await this.client.request('/QQLogin/PasswordLogin',{uin:account,passwordMd5});}
    catch(e){
      this.state.loginAttempts=attempts;this.state.loginLockedUntil=now+60000;
      this.state.lastLoginAt=now;this.state.lastLoginResult='failed';this.save();
      throw error(e.message);
    }
    const data=result&&typeof result==='object'?result:{};
    const next=data.needNewDevice?'new_device':(data.needVerify||data.proofWaterUrl)?'captcha':data.needSmsVerify?'sms':null;
    this.state.loginAttempts=attempts;this.state.lastLoginAt=now;this.state.lastLoginResult=next||'submitted';this.save();

    const masked=phone?account.replace(/^(\d{3})\d{4}(\d{4})$/,'$1****$2'):account;
    if(next==='new_device')return {ok:true,next,message:`${masked} 的密码已提交，QQ 判定为新设备，需要在手机 QQ 上扫码验证；请到原生登录页继续。`};
    if(next==='captcha')return {ok:true,next,message:`${masked} 的密码已提交，QQ 要求安全验证（滑块或短信验证码），请到原生登录页完成。`};
    if(next==='sms')return {ok:true,next,message:`${masked} 的密码已提交，等待短信验证码；短信校验尚未接入本面板。`};
    return {ok:true,next:null,message:`${masked} 的登录请求已提交，等待 QQ 返回结果；状态确认在线后才算成功。`};
  }
  async qrImage(){
    const view=await this.status();if(!view.qr.available)throw error('当前没有可用二维码，请查看登录状态');
    const bytes=fs.readFileSync(path.join(this.root,'runtime/napcat/cache/qrcode.png'));
    if(bytes.length>1024*1024||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw error('二维码图片无效');return bytes;
  }
  start(){if(this.timer)return;void this.tick().catch(()=>{});this.timer=setInterval(()=>this.tick().catch(()=>{}),15000);this.timer.unref?.();}
  close(){clearInterval(this.timer);this.timer=null;}
}
