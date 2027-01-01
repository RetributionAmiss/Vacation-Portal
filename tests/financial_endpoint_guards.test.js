'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

let state = null, held = false, busy = false, flushes = 0, touched = 0, beforeAcquire;
const stop = () => { assert.ok(held); touched++; throw Error('fixture reached storage'); };
const ctx = vm.createContext({
  LockService:{getScriptLock:()=>({
    tryLock(){
      if (busy || held) return false;
      if (beforeAcquire) beforeAcquire();
      held = true;
      return true;
    },
    releaseLock(){assert.ok(held); held=false;}
  })},
  PropertiesService:{getScriptProperties:()=>({
    getProperty(key){assert.ok(held); assert.equal(key,'FINANCIAL_SHEET_WRITER_V1'); return state;},
    setProperty(key,value){assert.ok(held); assert.equal(key,'FINANCIAL_SHEET_WRITER_V1'); state=value;}
  })},
  SpreadsheetApp:{flush(){assert.ok(held); flushes++;}},
  assertOrganizerFromValues_(){},
  getSpreadsheet_:stop,
  setupVacationPortalSilent_:stop,
  ensurePortalSchemaCurrent_:stop
});
for (const file of ['DataIntegrity','Payments','Payments_Confirmation','Payments_Installment_Generation','Planning_Common','Budget']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file+'.gs'),'utf8'),ctx,{filename:file+'.gs'});
}
const names=['savePaymentShares','saveBookingPlan','savePaymentScheduleItem','deletePaymentScheduleItem',
  'saveBookingPayment','deleteBookingPayment','setBookingPaymentConfirmation','generatePaymentInstallments','saveBudget'];
const calls=names.map(name=>epoch=>ctx[name]({financialEpoch:epoch,authority:'sheets',id:'fixture'}));
calls.push(epoch=>ctx.deletePlannerItem('Budget','fixture',epoch));
for(const call of calls) assert.throws(()=>call(),/fixture reached storage/);
assert.equal(touched,10);
assert.equal(held,false);
assert.throws(()=>ctx.transitionFinancialSheetWriter_(0,'sheets'),/transition/);
assert.equal(ctx.transitionFinancialSheetWriter_(0,'frozen'),1);
assert.equal(state,'frozen:1');
assert.throws(()=>ctx.transitionFinancialSheetWriter_(0,'sheets'),/stale/);
for (const call of calls) assert.throws(()=>call(1),/FINANCE_PAUSED/);
assert.equal(touched,10);
assert.throws(()=>ctx.deletePlannerItem('Meals','fixture'),/fixture reached storage/);
assert.equal(ctx.transitionFinancialSheetWriter_(1,'sheets'),2);
for(const call of calls){
  for(const stale of [undefined,null,1,'2',3]) assert.throws(()=>call(stale),/FINANCE_PAUSED/);
  assert.throws(()=>call(2),/fixture reached storage/);
}
assert.equal(touched,21);
for(const invalid of ['', 'primary:2','sheets:02','sheets:9007199254740993','unknown']){
  state=invalid;
  assert.throws(()=>calls[0](2),/FINANCE_PAUSED/);
}
state='sheets:2';
beforeAcquire=()=>{state='frozen:3';};
assert.throws(()=>calls[0](2),/FINANCE_PAUSED/);
beforeAcquire=null;
busy=true;
assert.throws(()=>ctx.transitionFinancialSheetWriter_(3,'sheets'),/SAVE_BUSY/);
assert.equal(state,'frozen:3');
busy=false;
assert.equal(ctx.transitionFinancialSheetWriter_(3,'sheets'),4);
const prior=flushes;
assert.equal(ctx.withPortalMutationLock_(()=>42,{epoch:4}),42);
assert.equal(flushes,prior+1);
assert.equal(held,false);
ctx.assertOrganizerFromValues_=()=>{throw Error('organizer required');};
assert.throws(()=>ctx.saveBookingPlan({financialEpoch:4}),/organizer required/);
assert.equal(held,false);

// Exercise real save logic through in-memory workbook and authorization boundaries.
const ledger=[], cache=new Map(), budget=[['Budget ID','Amount']];
const budgetSheet={
  getDataRange:()=>({getValues:()=>budget}),
  getLastRow:()=>budget.length,
  getRange:row=>({setValues:rows=>{assert.ok(held); budget[row-1]=rows[0];}}),
  deleteRow:row=>{assert.ok(held); budget.splice(row-1,1);}
};
Object.assign(ctx,{
  CacheService:{getScriptCache:()=>({get:key=>cache.get(key),put:(key,v)=>cache.set(key,v)})},
  getSpreadsheet_:()=>({getSheetByName:name=>{assert.equal(name,'Budget');return budgetSheet;}}),
  uid_:prefix=>prefix+'-fixture', serializeValue_:value=>value,
  ensurePaymentSheets_:()=>assert.ok(held),
  paymentCabin_:()=>({'Cabin ID':'test'}),
  paymentTravelerMap_:()=>({payer:{Name:'Fixture'}}),
  bookingPlanForCabin_:()=>null,bookingTravelerIds_:()=>[],
  assertTravelerSelf_:(device,payer)=>{if(device!=='bound'||payer!=='payer')throw Error('wrong payer');},
  appendObject_:(name,row)=>{assert.ok(held);assert.equal(name,'Payments');ledger.push(row);},
  buildPaymentData_:()=>ledger
});
for(const epoch of [undefined,4]){
  state=epoch===undefined?null:'sheets:4';
  const payment={requestId:'pay'+epoch,amount:'12.34',financialEpoch:epoch,
    paidByTravelerId:'payer',deviceId:'bound',recipientName:'Agency',cabinId:'test'};
  const item={requestId:'budget'+epoch,Amount:18,financialEpoch:epoch};
  const count=ledger.length;
  assert.throws(()=>ctx.saveBookingPayment({...payment,deviceId:'other'}),/wrong payer/);
  ctx.saveBookingPayment(payment);
  ctx.saveBookingPayment(payment);
  assert.equal(ledger.length,count+1);
  assert.equal(ledger[count].Amount,12.34);
  ctx.saveBudget(item);
  ctx.saveBudget(item);
  assert.equal(budget.length,2);
  assert.equal(budget[1][1],18);
  state='frozen:5';
  assert.throws(()=>ctx.saveBudget(item),/FINANCE_PAUSED/);
  assert.throws(()=>ctx.saveBookingPayment(payment),/FINANCE_PAUSED/);
  assert.throws(()=>ctx.deletePlannerItem('Budget','BUDGET-fixture',epoch),/FINANCE_PAUSED/);
  assert.equal(budget.length,2);
  state=epoch===undefined?null:'sheets:4';
  ctx.deletePlannerItem('Budget','BUDGET-fixture',epoch);
  assert.equal(budget.length,1);
}
ctx.SpreadsheetApp.flush=()=>{throw Error('flush failed');};
assert.throws(()=>ctx.withPortalMutationLock_(()=>1,{epoch:4}),/flush failed/);
assert.equal(held,false);
console.log('All ten financial endpoints, freeze, cache retries, payment and Budget saves passed');
