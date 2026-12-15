


function linkHosts(hosts) {
  const list = Array.isArray(hosts) ? hosts : hosts ? [hosts] : [];
  return list.map(value => String(value ?? '').trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[/?#].*$/, '')
    .replace(/[^\w.-]/g, ''))
    .filter(Boolean);
}
function hostOf(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(/^(?:https?:)?\/\//i.test(raw) ? raw : 'https://' + raw);
    return url.hostname.toLowerCase();
  } catch { return ''; }
}
export function isWhitelistedLink(value, hosts = []) {
  const host = hostOf(value);
  if (!host) return false;
  return linkHosts(hosts).some(allowed => host === allowed || host.endsWith('.' + allowed));
}
export function qqText(value, allowedLinks = []){
 let text=String(value??'');
 const allowed=raw=>isWhitelistedLink(raw, allowedLinks);
 const refs=new Map();
 text=text.replace(/^\s*\[([^\]\n]+)\]:\s*((?:https?:\/\/|www\.)[^\n]*)$/gim,(_m,id,url)=>{
  const clean=String(url).trim();
  refs.set(id.toLowerCase(),clean);
  return allowed(clean)?clean:'';
 });
 text=text.replace(/\[([^\]\n]+)\]\[([^\]\n]*)\]/g,(m,label,id)=>refs.has((id||label).toLowerCase())?label:m);
 const link=/!?\[([^\]\n]*)\]\s*\(\s*(?=https?:\/\/|www\.)/gi;
 let output='',cursor=0,match;
 while((match=link.exec(text))){
  if(match.index<cursor)continue;
  let depth=1,end=link.lastIndex;
  for(;end<text.length&&depth;end++){if(text[end]==='(')depth++;if(text[end]===')')depth--;}
  if(depth)continue;
  const destination=text.slice(link.lastIndex,end-1).trim().replace(/^<|>$/g,'');
  const keep=match[0][0]!=='!'&&allowed(destination);
  output+=text.slice(cursor,match.index)+(keep?`${match[1]} ${destination}`:match[1]);cursor=end;link.lastIndex=end;
 }
 text=output+text.slice(cursor);
 text=text.replace(/<a\b[^>]*href\s*=\s*["'](https?:\/\/[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,(_m,url,label)=>{
  const name=String(label).replace(/<[^>]*>/g,'').trim();
  return allowed(url)&&url?`${name} ${url}`.trim():name;
 }).replace(/<(?:https?:\/\/|www\.)[^>\n]+>/gi,m=>allowed(m.slice(1,-1))?m.slice(1,-1):'')
  .replace(/(?:https?:\/\/|www\.)[^\s<>"'，。！？；、（）【】\u3400-\u9fff]+/gi,m=>allowed(m)?m:'')
  .replace(/\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|cn|net|org|io|dev|app|ai|tw|uk|us|co|info|me|gg|edu|gov|tech|top|xyz|online|site)(?:\/[^\s<>"'，。！？；、（）【】\u3400-\u9fff]*)?\b/gi,m=>allowed(m)?m:'')
  .replace(/\uE200[^\uE201]*\uE201|\uE202[^\uE203]*\uE203/g,'')
  .replace(/\[\s*\]|\(\s*\)|（\s*）/g,'').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
 return text;
}
import { cleanReplyText } from './text-clean.mjs';
import { isInternalRecordDump } from './internal-record-guard.mjs';
import { outboundText } from './reply-text-guard.mjs';


export { cleanReplyText, looksEscaped } from './text-clean.mjs';
export { outboundText } from './reply-text-guard.mjs';


export function qqOutgoingParams(action,params,allowedLinks=[],schema={}){
 if(!['send_group_msg','send_private_msg'].includes(action)||!Array.isArray(params?.message))return params;
 let blockedInternal=false;
 const message=params.message.flatMap(s=>{
  if(s.type!=='text')return [s];

  const original=String(s.data?.text??'');

  if(isInternalRecordDump(original)||isInternalRecordDump(cleanReplyText(original))){blockedInternal=true;return [];}


  const normalized=outboundText(original,schema);

  if(!normalized){if(original.trim())blockedInternal=true;return [];}
  const cleaned=qqText(normalized,allowedLinks);
  if(cleaned)return [{...s,data:{...s.data,text:cleaned}}];

  if(normalized.trim())return [{...s,data:{...s.data,text:'网址已省略。'}}];
  return [];
 });

 if(blockedInternal&&message.every(s=>s.type==='at'||s.type==='reply'))return {...params,message:[]};
 return {...params,message};
}
