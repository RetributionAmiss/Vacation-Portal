import { googleTransport } from '../scripts/financial-primary/google.mjs';
import { deliverOne } from '../scripts/financial-primary/backup.mjs';
import assert from 'node:assert/strict';

const spreadsheetId='1ToRqqMjXCB7n3JxpefAgu7Xy8Ia4Ur3pEib4Z-NCkrc';
let collision=false;
let clients=0, sends=0, released=0, ack=0;
const transport=googleTransport({
  makeAuth:()=>{
    const n=++clients;
    return { getAccessToken:async()=>{
      if(n===1) throw Error('private provider detail');
      if(n===2) return null;
      return 'fake-'+n;
    }};
  },
  send:async (url,init)=>{
    assert.match(url,/FinancialBackup!A12%3AZ12\?/);
    assert.equal(init.headers.Authorization,sends===0?'Bearer fake-3':'Bearer fake-4');
    if (init.method==='GET') return {ok:true,json:async()=>collision?{values:[['other']]}:{}};
    sends++;
    if(sends===1) return {ok:false,status:401};
    if(sends===2) return {ok:false,status:403};
    if(sends===3) return {ok:false,status:429};
    return {ok:true,status:200,json:async()=>({spreadsheetId,updatedRows:1,updatedData:JSON.parse(init.body)})};
  }
});
const db={query:async sql=>{
  if(sql.includes('with pending')) return {rows:[{id:'11',stamp:'fixture',snapshot:{a:1},lease:'fixture'}]};
  if(sql.includes('delivered_at=clock_timestamp()')) ack++;
  else released++;
  return {rows:[{seq:11}]};
}};
const attempt=async()=>deliverOne(db,{spreadsheetId,token:await transport.getToken(),request:transport.request});
for(let i=0;i<2;i++) await assert.rejects(attempt(),/^Error: Sheets authentication unavailable$/);
assert.equal(sends,0);
await assert.rejects(transport.request('https://example.invalid/',{}),/Unexpected Sheets destination/);
for(const status of [401,403,429]) await assert.rejects(attempt(),new RegExp('HTTP '+status));
assert.equal(ack,0);
assert.equal(released,3);
assert.equal(await attempt(),true);
assert.deepEqual([clients,sends,ack],[4,4,1]);
collision=true;
await assert.rejects(attempt(),/already holds different data/);
assert.deepEqual([sends,ack,released],[4,1,4]);
console.log('Google credential failure, renewal, destination guard and retry checks passed');
