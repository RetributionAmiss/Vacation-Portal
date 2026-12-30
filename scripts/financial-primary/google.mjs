import { GoogleAuth } from 'google-auth-library';
import { runBackup } from './backup.mjs';

const sandbox = '1ToRqqMjXCB7n3JxpefAgu7Xy8Ia4Ur3pEib4Z-NCkrc';
const scopes = ['https://www.googleapis.com/auth/spreadsheets'];

// Dedicated sandbox identity only. No key files, token logging or automatic startup.
export function googleTransport({ makeAuth = () => new GoogleAuth({scopes}), send = fetch } = {}) {
  let auth;
  return {
    async getToken() {
      try {
        auth ??= makeAuth();
        const token = await auth.getAccessToken();
        if (typeof token !== 'string' || !token.trim()) throw Error();
        return token;
      } catch {
        auth = undefined;
        throw Error('Sheets authentication unavailable');
      }
    },
    async request(url, init) {
      if (!url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/'+sandbox+'/values/FinancialBackup!') ||
          init.method !== 'PUT' || init.redirect !== 'error') throw Error('Unexpected Sheets destination');
      // Dedicated single-writer tab. Reject sequence reuse across database resets.
      const target = new URL(url);
      const range = decodeURIComponent(target.pathname.split('/').pop());
      const row = /^FinancialBackup!A([1-9][0-9]*):Z([1-9][0-9]*)$/.exec(range);
      const values = JSON.parse(init.body).values;
      if (!row || row[1]!==row[2] || values.length!==1 ||
          BigInt(values[0][0])+1n!==BigInt(row[1]) ||
          target.searchParams.get('valueInputOption')!=='RAW') throw Error('Invalid backup range');
      target.search = '?valueRenderOption=UNFORMATTED_VALUE';
      const prior = await send(target.href, {
        method:'GET',redirect:'error',signal:init.signal,headers:{Authorization:init.headers.Authorization}
      });
      if (!prior.ok) {
        if (prior.status===401) auth=undefined;
        return prior;
      }
      const existing=(await prior.json()).values ?? [];
      if (existing.length && JSON.stringify(existing)!==JSON.stringify(values))
        throw Error('Backup row already holds different data');
      const response = await send(url, init);
      // A failed attempt remains queued. Discard the cached client before retry.
      if (response.status === 401) auth = undefined;
      return response;
    }
  };
}

export function runGoogleSandbox(db, { signal, onFailure }) {
  return runBackup(db, { signal, onFailure, spreadsheetId:sandbox, ...googleTransport() });
}
