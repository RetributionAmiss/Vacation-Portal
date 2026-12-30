import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
const src=readFileSync('scripts/financial-primary/staging-timer.gs.txt','utf8');
let rows=Array(26).fill(''),writes=0,lost=true,acked=false,formula=false;
const job={state:'claimed',id:'8',lease:'fixture',stamp:'2026-12-30T00:00:00.000000Z',data:'YQ=='};
const sheet={getMaxRows:()=>1000,getMaxColumns:()=>26,
  getRange(row,start,height,width){
    assert.equal(row,9);
    return {getFormulas:()=>[Array(26).fill(formula?'=1':'')],isBlank:()=>!rows.some(Boolean)&&!formula,
      getValues:()=>[rows],setNumberFormat(){return this},setValues([v]){
        assert.equal(width,v.length);writes++;rows.splice(0,width,...v)
      }};
  }};
const context=vm.createContext({SpreadsheetApp:{flush(){}},UrlFetchApp:{fetch(url,init){
  assert.equal(url,'https://gdejnqjuwozxyuwecaej.supabase.co/functions/v1/pr78-timer');
  const {op,item}=JSON.parse(init.payload);
  if(op!=='claim')assert.equal(item,8);
  if(op==='ack'){
    if(lost)throw Error('lost');
    acked=true;
  }
  const r=op==='claim'?(acked?{state:'idle',pending:0}:job):{state:'accepted'};
  return {getResponseCode:()=>200,getContentText:()=>JSON.stringify(r)};
}}});
vm.runInContext(src,context);
const run=()=>context.drain78_(sheet,'fixture',Date.now()+60000);
rows[0]='other';assert.throws(run,/pending/);assert.equal(writes,0);
rows[0]='';assert.throws(run,/pending/);assert.equal(writes,1);assert.equal(acked,false);
lost=false;assert.match(run(),/empty/);assert.equal(writes,1);
formula=true;assert.throws(()=>context.save78_(sheet,job),/Collision/);
for(const id of ['7','1000'])assert.throws(()=>context.save78_(sheet,{...job,id}),/Invalid row/);
assert.throws(()=>context.save78_(sheet,{...job,data:'A'.repeat(920001)}),/Capacity/);
assert.equal(writes,1);
console.log('PASS collision, lost acknowledgement, replay, formulas, reserved rows and capacity');
