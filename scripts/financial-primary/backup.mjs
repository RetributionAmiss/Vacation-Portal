// One invocation drains one event. No timers, credentials or deployment hooks.
export async function deliverOne(db, { spreadsheetId, token, request }) {
  if (typeof request !== 'function' || !/^[A-Za-z0-9_-]+$/.test(spreadsheetId || '') || !token) throw Error('Missing backup configuration');
  const { rows: [job] } = await db.query(`
    with pending as (
      select seq from private.financial_journal
      where delivered_at is null and next_try <= clock_timestamp()
      order by seq limit 1 for update skip locked
    )
    update private.financial_journal j set lease=gen_random_uuid(),attempts=attempts+1,
      next_try=clock_timestamp()+interval '2 minutes'
    from pending where j.seq=pending.seq
    returning j.seq::text as id,j.lease,j.snapshot::text as payload,to_char(j.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as stamp`);
  if (!job) return false;
  try {
    // Stable row per event, including retries after an ambiguous network failure.
    const row = BigInt(job.id)+1n;
    const range = 'FinancialBackup!A'+row+':Z'+row;
    const payload = Buffer.from(job.payload).toString('base64');
    const parts = payload.match(/.{1,40000}/g);
    if (parts.length > 23) throw Error('Backup exceeds row size');
    const values = [job.id,job.stamp,String(parts.length),...parts];
    const url = 'https://sheets.googleapis.com/v4/spreadsheets/'+spreadsheetId+
      '/values/'+encodeURIComponent(range)+'?valueInputOption=RAW&includeValuesInResponse=true&responseValueRenderOption=UNFORMATTED_VALUE';
    const response = await request(url, {
      method:'PUT',redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({majorDimension:'ROWS',values:[values]})
    });
    if (!response.ok) throw Error('Sheets HTTP '+response.status);
    const result = await response.json();
    if (result.spreadsheetId!==spreadsheetId || result.updatedRows!==1 ||
        JSON.stringify(result.updatedData?.values)!==JSON.stringify([values])) throw Error('Backup verification failed');
    const ack = await db.query(`update private.financial_journal set delivered_at=clock_timestamp(),lease=null
      where seq=$1 and lease=$2 and delivered_at is null returning seq`,[job.id,job.lease]);
    if (!ack.rows.length) throw Error('Lost backup lease');
    return true;
  } catch (error) {
    await db.query(`update private.financial_journal set lease=null,
      next_try=clock_timestamp()+interval '10 seconds'*power(2,least(attempts,8))
      where seq=$1 and lease=$2 and delivered_at is null`,[job.id,job.lease]);
    throw error;
  }
}

// Host-provided pooled database client and short-lived Sheets access token.
// The host must explicitly start the loop and supply an AbortSignal.
export async function runBackup(db, config) {
  const { signal, spreadsheetId, getToken, onFailure } = config;
  if (!signal || !spreadsheetId || typeof getToken !== 'function' || typeof onFailure !== 'function')
    throw Error('Incomplete backup worker configuration');
  const { setTimeout: delay } = await import('node:timers/promises');
  while (!signal.aborted) {
    try {
      const token = await getToken();
      if (signal.aborted) break;
      if (await deliverOne(db,{spreadsheetId,token,request:config.request})) continue;
    } catch {
      // Never send row contents, access tokens or raw provider errors to logs.
      onFailure('financial_backup_failed');
    }
    if (!signal.aborted) await delay(15000,undefined,{signal}).catch(err=>{
      if (err.name!=='AbortError') throw err;
    });
  }
}
