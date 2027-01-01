const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {HEADERS}=require('../scripts/payments_budget_shadow_seed.cjs');
const {reconcile}=require('../scripts/financial-primary/workbook.cjs');
const cabin='CABIN-CAA970CF74',date=46023,time=date+0.5;
const stamp=new Date((date-25569)*86400000+17*3600000).toISOString();
const tabs={
  'Booking Plans':[HEADERS.plans,['P',cabin,'B, A','Agency',10,'',time,time,'Adult']],
  'Payment Shares':[HEADERS.shares,['S',cabin,'A','Adult',10,3.335,3.34,'',time,time]],
  'Payment Schedule':[HEADERS.schedule,['D',cabin,'Due',date,10,'A','Traveler','B','','',time,time]],
  Payments:[HEADERS.payments.slice(0,12),['X',cabin,'D','A','Traveler','B','',10,date,'',time,time]],
  Budget:[HEADERS.budget,['Y','Food','Lunch',10,'A','','','','','','','No']]
};
const records=[{cabin,payment_links:true,
  plans:[['P',cabin,'A,B','Agency','1000','',stamp,stamp,'Adult']],
  shares:[['S',cabin,'A','Adult','1000','3.335','334','',stamp,stamp,'334',true]],
  schedule:[['D',cabin,'Due',stamp.slice(0,10),'1000','A','Traveler','B','','',stamp,stamp]],
  payments:[['X',cabin,'D','A','Traveler','B','','1000',stamp.slice(0,10),'',stamp,stamp,'','','','']],
  budget:[['Y','Food','Lunch','1000','A','','','','','','','No']]
}];
assert.equal(reconcile(tabs,records).match,true);
for(const tab of Object.keys(tabs)){
  const altered=structuredClone(tabs);
  altered[tab].push(altered[tab][1]);
  assert.throws(()=>reconcile(altered,records),/duplicate/);
  altered[tab].length=1;
  assert.equal(reconcile(altered,records).match,false);
}
for(const [domain,index,value] of [['plans',2,'A,C'],['shares',10,'333'],['shares',11,false],
  ['schedule',3,'2026-05-01'],['payments',12,'Confirmed'],['payments',11,'invalid'],['budget',3,'1001']]){
  const changed=structuredClone(records);
  changed[0][domain][0][index]=value;
  assert.equal(reconcile(tabs,changed).match,false);
}
assert.throws(()=>reconcile(tabs,[]));
assert.throws(()=>reconcile(tabs,[{...records[0],payment_links:false}]));
const input={timeZone:'America/New_York',before:tabs,after:tabs,records};
const run=data=>spawnSync(process.execPath,['scripts/financial-primary/workbook.cjs'],
  {input:JSON.stringify(data),encoding:'utf8'});
assert.equal(run(input).status,0);
assert.equal(run({...input,after:{}}).status,1);
assert.equal(run({...input,timeZone:'UTC'}).status,1);
assert.ok(!run(input).stdout.includes('Lunch'));
