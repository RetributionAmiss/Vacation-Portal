// Disposable rehearsal only. Use a dedicated autocommit connection. The injected
// handler represents a trusted, already-authorized Apps Script operation.
export async function dispatchSheet(client,input,handlers) {
  const ticket=structuredClone(input);
  const handler=handlers.get(ticket.method);
  if(typeof handler!=='function') throw Error('missing Sheet handler');
  // Bind the exact JSON body persisted in PostgreSQL to the dispatched call.
  ticket.values=JSON.parse(JSON.stringify(ticket.values));
  await record(client,ticket,null);
  // Never retry an ambiguous external call. Preserve its open reservation.
  const result=await handler(structuredClone(ticket.values));
  if(result?.ok!==true) throw Error('unverified Sheet response');
  await resolveSheet(client,ticket,'applied');
  return result;
}

// Operator-only after checking the workbook and ensuring the original call
// cannot still commit. A timeout by itself never establishes absence.
export async function resolveSheet(client,ticket,outcome) {
  if(!['applied','absent'].includes(outcome)) throw Error('invalid outcome');
  await record(client,ticket,outcome);
}

async function record(client,{epoch,request,method,values},outcome) {
  await client.query('select private.preview_sheet_request($1,$2,$3,$4,$5)',
    [epoch,request,method,JSON.stringify(values),outcome]);
}
