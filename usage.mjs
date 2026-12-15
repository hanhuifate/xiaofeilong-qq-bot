const hour=3600000,day=24*hour;
const empty=()=>({requests:0,calls:0,unknownCalls:0,inputTokens:0,cachedTokens:0,outputTokens:0,totalTokens:0,uncachedTokens:0,cacheRate:null,firstAt:null,lastAt:null});
const categorySQL=`CASE WHEN json_extract(data,'$.maintenance')=1 OR json_extract(data,'$.route') IN ('migration','verification') THEN 'maintenance'
 WHEN (chat NOT GLOB '*[^0-9]*' AND length(chat) BETWEEN 1 AND 12)
 OR (substr(chat,1,8)='private:' AND substr(chat,9) NOT GLOB '*[^0-9]*' AND length(substr(chat,9)) BETWEEN 1 AND 12) THEN 'conversation'
 ELSE 'tests' END`;


export function readUsage(db,{chat='',now=Date.now()}={}) {
  if(chat&&!/^(?:private:)?\d{1,12}$/.test(chat))throw Error('USAGE_CHAT_INVALID');
  const startOfToday=Math.floor((now+8*hour)/day)*day-8*hour;
  const sql=`WITH rows AS (SELECT at,${categorySQL} AS category,
    CASE WHEN COALESCE(json_extract(data,'$.estimated'),0)=0 THEN 1 ELSE 0 END AS measured,
    MAX(0,input_tokens) AS input_count,MIN(MAX(0,cached_tokens),MAX(0,input_tokens)) AS cached_count,MAX(0,output_tokens) AS output_count
    FROM model_usage WHERE at>=? AND at<=?${chat?' AND chat=?':''})
    SELECT category,COUNT(*) AS requests,SUM(measured) AS calls,SUM(1-measured) AS unknownCalls,
    SUM(CASE WHEN measured THEN input_count ELSE 0 END) AS inputTokens,
    SUM(CASE WHEN measured THEN cached_count ELSE 0 END) AS cachedTokens,
    SUM(CASE WHEN measured THEN output_count ELSE 0 END) AS outputTokens,MIN(at) AS firstAt,MAX(at) AS lastAt
    FROM rows GROUP BY category`;
  const statement=db.prepare(sql),windows={};
  for(const [key,since] of Object.entries({today:startOfToday,last24h:now-day,lastHour:now-hour,all:0})) {
    const result={conversation:empty(),tests:empty(),maintenance:empty(),combined:empty()};
    for(const row of statement.all(since,now,...(chat?[chat]:[]))){
      const {category,...values}=row;
      result[category]={...values,totalTokens:row.inputTokens+row.outputTokens,uncachedTokens:row.inputTokens-row.cachedTokens,
        cacheRate:row.inputTokens?row.cachedTokens/row.inputTokens:null};
    }
    for(const item of [result.conversation,result.tests,result.maintenance]){
      for(const field of ['requests','calls','unknownCalls','inputTokens','cachedTokens','outputTokens','totalTokens','uncachedTokens'])result.combined[field]+=item[field];
      if(item.firstAt!==null)result.combined.firstAt=Math.min(result.combined.firstAt??item.firstAt,item.firstAt);
      if(item.lastAt!==null)result.combined.lastAt=Math.max(result.combined.lastAt??item.lastAt,item.lastAt);
    }
    result.combined.cacheRate=result.combined.inputTokens?result.combined.cachedTokens/result.combined.inputTokens:null;
    windows[key]=result;
  }
  return {available:true,generatedAt:new Date(now).toISOString(),timezone:'Asia/Shanghai',chat,todayStartsAt:new Date(startOfToday).toISOString(),windows};
}


export function rateLimitView(result,now=Date.now()) {
  const bucket=result?.rateLimitsByLimitId?.codex||result?.rateLimits;
  const window=value=>{
    if(typeof value?.usedPercent!=='number'||!Number.isFinite(value.usedPercent)||value.usedPercent<0)return null;
    return {usedPercent:value.usedPercent,remainingPercent:Math.max(0,Math.min(100,100-value.usedPercent)),
      windowDurationMins:typeof value.windowDurationMins==='number'?value.windowDurationMins:null,
      resetsAt:typeof value.resetsAt==='number'?value.resetsAt:null};
  };
  const primary=window(bucket?.primary),secondary=window(bucket?.secondary);
  return {available:!!(primary||secondary),checkedAt:new Date(now).toISOString(),stale:false,primary,secondary};
}
