'use strict';
const {HEADERS}=require('../payments_budget_shadow_seed.cjs');
const {moneyToCents}=require('../payments_budget_preflight.cjs');
const domains=['plans','shares','schedule','payments','budget'];
const keys=['Booking Plans','Payment Shares','Payment Schedule','Payments','Budget'];
const day=86400000;
const wall=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',
  month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function serial(value){
  if(typeof value!=='number'||!Number.isFinite(value)||value<1||value>2958465)throw Error('invalid serial');
  return Math.round(value*day)-25569*day;
}
function localTime(value){
  if(!/T.*(Z|[+-]\d\d:\d\d)$/.test(value))throw Error('invalid timestamp');
  const date=new Date(value);
  const p=Object.fromEntries(wall.formatToParts(date).map(x=>[x.type,x.value]));
  return Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second,date.getUTCMilliseconds());
}
function equal(field,a,b){
  if(['Booking Total','Source Total','Adjusted Share','Amount Due','Amount'].includes(field))
    return String(moneyToCents(a))===b;
  if(field==='Calculated Share')return typeof a==='number'&&a>=0&&b!=null&&b!==''&&a===Number(b);
  if(field==='Booking Traveler IDs'){
    const ids=v=>String(v??'').split(',').map(x=>x.trim()).sort();
    const list=ids(a);
    return !list.includes('')&&!list.includes('!missing')&&new Set(list).size===list.length&&list.join()===ids(b).join();
  }
  if(field==='Include in Rental Split')
    return ['Yes','No'].includes(a)&&a===b;
  if(a==null||a==='')return b==null||b==='';
  if(field.endsWith(' At'))return serial(a)===localTime(b);
  if(['Date','Due Date','Payment Date'].includes(field)&&typeof a==='number')
    return Number.isInteger(a)&&new Date(serial(a)).toISOString().slice(0,10)===b;
  return typeof a==='string'&&a===b&&b!=='!missing';
}
function reconcile(tabs,records){
  if(!Array.isArray(records)||records.length!==1||records[0].payment_links!==true||records[0].cabin!=='CABIN-CAA970CF74'||records[0].plans?.length!==1)
    throw Error('invalid scope');
  const report={};
  for(const [i,name] of domains.entries()){
    const [header,...input]=tabs[keys[i]];
    const fields=HEADERS[name];
    // Older Payments tabs omit all four confirmation fields.
    if(!(header.length===fields.length||(name==='payments'&&header.length===12))||
        !fields.slice(0,header.length).every((v,j)=>v===header[j]))throw Error(name+' schema');
    const rows=input.filter(r=>r.some(v=>v!=null&&v!==''));
    if(name!=='budget'&&rows.some(r=>r[1]!==records[0].cabin))throw Error('unexpected cabin');
    const db=records[0][name];
    if(!Array.isArray(db))throw Error(name+' incomplete database result');
    const index=(list,source)=>{
      const map=new Map();
      for(const row of list){
        const id=row[0];
        if(!Array.isArray(row)||typeof id!=='string'||!id.trim()||map.has(id)||
           (source?row.length>header.length:row.length!==fields.length+(name==='shares'?2:0)))
          throw Error(name+' invalid row or duplicate ID');
        map.set(id,row);
      }
      return map;
    };
    const left=index(rows,true),right=index(db,false);
    const issues={};
    const flag=k=>issues[k]=(issues[k]||0)+1;
    for(const [id,row] of left){
      const dest=right.get(id);
      if(!dest){flag('missing in database');continue;}
      for(const [j,field] of fields.entries()){
        let match=false;
        try{match=equal(field,row[j],dest[j]);}catch{ /* malformed value */ }
        if(!match)flag(field);
      }
      if(name==='shares'){
        const scaled=row[5]*100;
        const cents=Math.round(scaled+Number.EPSILON*Math.max(1,Math.abs(scaled))*4);
        if(!Number.isSafeInteger(cents)||String(cents)!==dest[10])flag('Calculated Share cents');
        if(dest[11]!==true)flag('booking plan link');
      }
    }
    for(const id of right.keys())if(!left.has(id))flag('missing in workbook');
    report[name]={sheet:left.size,database:right.size,issues};
  }
  return {match:Object.values(report).every(r=>!Object.keys(r.issues).length),report};
}
module.exports={reconcile};

// Offline operator check. Never print workbook data or raw parse exceptions.
if(require.main===module){
  try{
    const {before,after,records,timeZone}=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
    if(timeZone!=='America/New_York'||!require('node:util').isDeepStrictEqual(before,after))
      throw Error('unstable inputs');
    const result=reconcile(before,records);
    console.log(JSON.stringify(result));
    if(!result.match)process.exitCode=1;
  }catch{
    console.error('Workbook check blocked. Verify scope, captures, headers and IDs.');
    process.exitCode=1;
  }
}
