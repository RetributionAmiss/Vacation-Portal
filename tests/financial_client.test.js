'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const read=file=>fs.readFileSync(file,'utf8');
const script=name=>read('Client_'+name+'.html').replace(/^\s*<script>/,'').replace(/<\/script>\s*$/,'');
function fixture(token){
  const calls=[],timers=[],ui={dataset:{writer:token},classList:{toggle(){}}},message={},check={};
  const runner={
    withSuccessHandler(fn){this.ok=fn;return this;},
    withFailureHandler(fn){this.fail=fn;return this;},
    getFinancialWriterStatus(){calls.push({status:true,ok:this.ok,fail:this.fail});}
  };
  for(const name of ['saveBookingPayment','saveBudget','deletePlannerItem','setBookingPaymentConfirmation','generatePaymentInstallments']){
    runner[name]=function(...args){calls.push({name,args,ok:this.ok,fail:this.fail});};
  }
  const ctx=vm.createContext({
    window:{},document:{getElementById:id=>({financialWriter:ui,financialMessage:message,financialCheck:check})[id],
      addEventListener(){}},google:{script:{run:runner}},currentView:'payments',
    setTimeout:fn=>timers.push(fn),clearTimeout(){},toast(){},closeModal(){},render(){},loadPaymentData_(){},
    paymentState_:{payments:[],schedule:[]},DATA:{budget:[]},PLANNERS:{Budget:{id:'Budget ID',data:'budget',save:'saveBudget'}},
    plannerObjectFromForm_:()=>({Amount:4}),optimisticPlannerRecord_:()=>1,
    backgroundSaveMessage_:String,beginBackgroundSave_:()=>'',isLatestBackgroundSave_:()=>true,failBackgroundSave_(){}
  });
  const run=code=>vm.runInContext(code,ctx);
  run(script('Financial_Writer'));
  run(script('Payments_Optimistic'));
  run(script('Payments_Optimistic_Reconcile'));
  run('paymentOptimisticApply_=()=>()=>{};paymentOptimisticRender_=()=>{};paymentOptimisticRebaseAfterSuccess_=()=>{}');
  const queue=()=>run("paymentOptimisticQueueWrite_('Payment','test','saveBookingPayment',{amount:12},'Saved')");
  return {calls,timers,run,queue,check,message,ui};
}
for(const token of ['frozen:1','invalid','sheets:0','sheets:NaN','']){
  const f=fixture(token);f.queue();assert.equal(f.calls.length,0);
}
const f=fixture('sheets:2');
f.queue();
const original=f.calls[0].args[0];
assert.equal(original.financialEpoch,2);
assert.ok(original.requestId);
f.calls[0].fail(Error('Error: SAVE_BUSY: Another family update is still being saved. Please try again.'));
assert.equal(f.calls.length,1);
f.timers.shift()();
assert.equal(f.calls[1].args[0].requestId,original.requestId);
f.calls[1].fail(Error('SAVE_BUSY: Another family update is still being saved. Please try again.'));
f.timers.forEach(fn=>fn());
assert.equal(f.calls.length,2);
const legacy=fixture('legacy:0');
legacy.queue();
assert.ok(!('financialEpoch' in legacy.calls[0].args[0]));
legacy.calls[0].fail(Error('Network response lost'));
legacy.timers.forEach(fn=>fn());
assert.equal(legacy.calls.length,1);
const stale=fixture('sheets:4');
stale.queue();stale.queue();
stale.calls[0].fail(Error('Exception: FINANCE_PAUSED: out of date'));
stale.queue();
assert.equal(stale.calls.length,1);
assert.equal(stale.run('paymentOptimisticQueue_.jobs.length'),0);
const changed=fixture('sheets:2');
changed.check.onclick();
changed.calls[0].ok('sheets:4');
changed.queue();assert.equal(changed.calls.length,1);
assert.match(changed.message.textContent,/reopen/i);
const budget=fixture('sheets:2');
budget.run(script('Background_Save').split('savePlannerForm=function')[1].split('saveRoomForm=function')[0].replace(/^\(e,name\)/,'function savePlannerForm(e,name)'));
budget.run("savePlannerForm({preventDefault(){}},'Budget')");
assert.equal(budget.calls[0].args[0].financialEpoch,2);
assert.ok(budget.calls[0].args[0].requestId);
budget.run(script('Planning').slice(script('Planning').indexOf('function deletePlannerItem_(')));
budget.run("deletePlannerItem_('Budget','x')");
assert.deepEqual(budget.calls[1].args,['Budget','x',2]);
console.log('Financial client state, queue, retry and Budget transport passed');
const check=fixture('sheets:8');
check.run("currentView='dashboard';render()");
assert.equal(check.ui.hidden,true);
check.run("currentView='money';render()");
assert.equal(check.ui.hidden,false);
check.check.onclick();
check.calls[0].fail(Error('offline'));
check.queue();
assert.equal(check.calls.length,1);
check.check.onclick();
check.calls[1].ok('sheets:8');
check.queue();
assert.equal(check.calls.length,3);
assert.equal(check.calls[2].args[0].financialEpoch,8);

for(const token of ['frozen:5','sheets:6']){
  const direct=fixture(token);
  const confirmation=script('P1_Payment_Confirmation');
  const generation=script('Payment_Installment_Generation');
  direct.run(confirmation.slice(confirmation.indexOf('function setBookingPaymentConfirmationClient_'),confirmation.indexOf('renderPaymentHistory_=function')));
  direct.run(generation.slice(generation.indexOf('function saveGeneratedPaymentInstallments_'),generation.indexOf("document.addEventListener('input'")));
  direct.run(`
    const PWA_DEVICE_ID_='test';
    paymentState_.payments=[{'Payment ID':'p','Paid To Type':'Traveler'}];
    const paymentConfirmationCanManage_=()=>true,paymentOrganizerUi_=()=>false,
      paymentConfirmationApplyLocal_=()=>{},paymentPersistVisibleSnapshot_=()=>{},
      paymentGenerationMilestonesFromForm_=()=>[{amountDue:1,dueDate:'2027-01-01'}],
      paymentGenerationRecipientValues_=()=>({recipientType:'Agency'}),
      paymentGenerationLocalRows_=()=>[{}],withOrganizerAuthorization_=fn=>fn(),
      organizerAuthorizationValues_=v=>({...v,organizerToken:'fixture'});
    setBookingPaymentConfirmationClient_('p',true);
    saveGeneratedPaymentInstallments_({preventDefault(){}},'test');
  `);
  if(token==='frozen:5')assert.equal(direct.calls.length,0);
  else{
    assert.deepEqual(direct.calls.map(c=>c.name),['setBookingPaymentConfirmation','generatePaymentInstallments']);
    assert.equal(direct.calls[0].args[0].deviceId,'test');
    assert.equal(direct.calls[1].args[0].organizerToken,'fixture');
    for(const call of direct.calls)assert.equal(call.args[0].financialEpoch,6);
  }
}
const edit=fixture('sheets:7');
edit.run("paymentState_.payments=[{'Payment ID':'existing','Updated At':'2026-12-31T01:00:00Z'}];paymentOptimisticQueueWrite_('Payment','key','saveBookingPayment',{id:'existing',amount:9},'Saved')");
assert.equal(edit.calls[0].args[0].expectedUpdatedAt,'2026-12-31T01:00:00Z');
edit.calls[0].fail(Error('SAVE_BUSY: Another family update is still being saved. Please try again.'));
edit.check.onclick();
edit.calls[1].ok('frozen:8');
edit.timers.shift()();
assert.equal(edit.calls.length,2);
assert.equal(edit.run('paymentOptimisticQueue_.jobs.length'),0);
budget.calls[0].fail(Error('SAVE_BUSY: Another family update is still being saved. Please try again.'));
assert.equal(budget.timers.length,0);
const props={};
const server=vm.createContext({PropertiesService:{getScriptProperties:()=>({getProperty:()=>props.mode??null})}});
vm.runInContext(read('DataIntegrity.gs'),server);
for(const [input,output] of [[null,'legacy:0'],['frozen:3','frozen:3'],['sheets:4','sheets:4'],['bogus','unavailable']]){
  props.mode=input;
  assert.equal(server.getFinancialWriterStatus(),output);
}
console.log('Writer status, direct actions, stale queue and unversioned Budget safety passed');
