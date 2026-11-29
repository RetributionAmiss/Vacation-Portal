// Build a canonical snapshot without changing persisted amounts or generating installments.
function financialDependencyPayload(source, contract) {
  const domains = ['plans','shares','schedule','payments'];
  if (!source || !domains.every(k=>Array.isArray(source[k]) && source[k].length<=2000))
    throw Error('INCOMPLETE_FINANCIAL_SOURCE');
  if (source.plans.length!==1) throw Error('SINGLE_BOOKING_PLAN_REQUIRED');
  for (const k of domains) {
    const fields=contract.fields[k];
    if(source[k].some(row=>!row || Object.keys(row).some(f=>!fields.includes(f))))
      throw Error('UNSUPPORTED_SOURCE_COLUMN');
  }
  const rows=JSON.parse(contract.canonical({...source,budget:[]},source.finalizedRentalId)).domains;
  delete rows.budget;
  const installments=new Set(rows.schedule.map(row=>row[0]));
  if(rows.payments.some(row=>row[2] && !installments.has(row[2])))throw Error('PAYMENT_INSTALLMENT_MISSING');
  const travelers=rows.shares.map(row=>row[2]);
  if(travelers.includes('') || new Set(travelers).size!==travelers.length)throw Error('INVALID_TRAVELER_SHARE');
  return rows;
}
if(typeof globalThis!=='undefined')globalThis.financialDependencyPayload=financialDependencyPayload;
if(typeof module!=='undefined')module.exports=financialDependencyPayload;
