'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const code = fs.readFileSync(require('node:path').join(__dirname,'../FinancialDependencySource.gs'),'utf8');
const selected = {'Cabin ID':'CABIN-A'}, other = {'Cabin ID':'CABIN-B'};
function snapshot({missing,plans=[other,selected],rental='CABIN-A'}={}) {
  let locked=false;
  const context=vm.createContext({
    withPortalMutationLock_(fn){locked=true;try{return fn();}finally{locked=false;}},
    finalizedRentalFocusId_(){assert(locked);return rental;},
    getSpreadsheet_:()=>({getSheetByName:name=>name!==missing}),
    readSheet_(name){assert(locked);return name==='Booking Plans'?plans:[selected,other];}
  });
  vm.runInContext(code,context);
  return context.financialDependencySource_();
}
const result=snapshot();
for(const key of ['plans','shares','schedule','payments']){
  assert.equal(result[key].length,1);
  assert.equal(result[key][0],selected);
}
for(const name of ['Booking Plans','Payment Shares','Payment Schedule','Payments'])
  assert.throws(()=>snapshot({missing:name}),/FINANCIAL_SOURCE_INCOMPLETE/);
for(const plans of [[],[selected,selected]])
  assert.throws(()=>snapshot({plans}),/SINGLE_BOOKING_PLAN_REQUIRED/);
assert.throws(()=>snapshot({rental:''}),/FINALIZED_RENTAL_REQUIRED/);
console.log('PASS locked financial snapshot, rental isolation, missing sheets and plan ambiguity');
