import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.115.0/+esm';

const config = window.VACATION_PORTAL_CONFIG || {};
const supabaseUrl = String(config.supabaseUrl || '').trim();
const publishableKey = String(config.supabasePublishableKey || '').trim();
const enabled = Boolean(supabaseUrl && publishableKey);
const LAST_EMAIL_KEY = 'vacationPortalSupabaseLastEmailV1';
const PENDING_OTP_KEY = 'vacationPortalSupabasePendingOtpV1';
const PENDING_OTP_MAX_AGE_MS = 15 * 60 * 1000;

let client = null;
let currentSession = null;
let currentMemberships = [];
let authMessage = '';
let authBusy = false;
let accountButton = null;
let overlay = null;
let dialog = null;
let lastFocused = null;
let initialized = false;
let checkingSession = true;
let signingOut = false;
let membershipRevision = 0;
let restoreInFlight = false;
let sessionRevision = 0;
let reconnectNeeded = false;
let pendingEmail = readLastEmail();
let otpRequested = restorePendingOtp();

const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, character => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
})[character]);

function readLastEmail() {
  try {
    return String(localStorage.getItem(LAST_EMAIL_KEY) || '').trim();
  } catch (error) {
    return '';
  }
}

function saveLastEmail(email) {
  const value = String(email || '').trim();
  pendingEmail = value;
  try {
    if (value) localStorage.setItem(LAST_EMAIL_KEY, value);
    else localStorage.removeItem(LAST_EMAIL_KEY);
  } catch (error) {}
}

function restorePendingOtp() {
  try {
    const pending = JSON.parse(localStorage.getItem(PENDING_OTP_KEY) || 'null');
    if (!pending || !pending.email || !pending.requestedAt) return false;
    if (Date.now() - Number(pending.requestedAt) > PENDING_OTP_MAX_AGE_MS) {
      localStorage.removeItem(PENDING_OTP_KEY);
      return false;
    }
    pendingEmail = String(pending.email || '').trim();
    return Boolean(pendingEmail);
  } catch (error) {
    return false;
  }
}

function rememberPendingOtp(email) {
  saveLastEmail(email);
  otpRequested = true;
  try {
    localStorage.setItem(PENDING_OTP_KEY, JSON.stringify({
      email: pendingEmail,
      requestedAt: Date.now()
    }));
  } catch (error) {}
}

function clearPendingOtp() {
  otpRequested = false;
  try {
    localStorage.removeItem(PENDING_OTP_KEY);
  } catch (error) {}
}

function ensureStyles() {
  if (document.getElementById('vacationSupabaseAuthStyles')) return;
  const style = document.createElement('style');
  style.id = 'vacationSupabaseAuthStyles';
  style.textContent = `
    #supabaseAccountButton{
      pointer-events:auto!important;display:grid!important;place-items:center!important;
      width:42px!important;min-width:42px!important;height:42px!important;min-height:42px!important;
      margin-top:8px!important;padding:0!important;border:1px solid #2a3141!important;
      border-radius:50%!important;color:#f1d892!important;background:#121827!important;
      box-shadow:0 5px 16px rgba(0,0,0,.22)!important;font-size:17px!important;line-height:1!important;cursor:pointer!important
    }
    #supabaseAccountButton{position:relative}
    #supabaseAccountButton::before{
      content:attr(data-status);position:absolute;right:calc(100% + 6px);white-space:nowrap;
      padding:6px 9px;background:#121827;color:#f1d892;border:1px solid #536079;
      border-radius:16px;font:600 12px/1.2 system-ui;pointer-events:auto
    }
    #supabaseAccountButton[data-signed-in="true"]::before{content:"✓";right:-2px;bottom:-2px;padding:2px 4px;background:#164536;color:white}
    #supabaseAccountButton[data-signed-in="true"]{
      border-color:#d8b565!important;box-shadow:0 0 0 2px rgba(216,181,101,.16),0 5px 16px rgba(0,0,0,.22)!important
    }
    .supabase-auth-overlay{
      position:fixed;inset:0;z-index:7000;display:grid;place-items:center;
      padding:max(18px,env(safe-area-inset-top)) max(18px,env(safe-area-inset-right))
        max(18px,env(safe-area-inset-bottom)) max(18px,env(safe-area-inset-left));
      background:rgba(5,9,16,.72);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)
    }
    .supabase-auth-overlay[hidden]{display:none!important}
    .supabase-auth-dialog{
      width:min(470px,100%);max-height:calc(100dvh - 36px);overflow:auto;padding:22px;
      border:1px solid #2a3141;border-radius:20px;color:#f7f5ef;background:#121827;
      box-shadow:0 24px 70px rgba(0,0,0,.45)
    }
    .supabase-auth-dialog .eyebrow{margin:0 0 5px;color:#d8b565;font-size:11px;font-weight:900;letter-spacing:.12em}
    .supabase-auth-dialog summary{cursor:pointer;padding:12px 0;color:#f2d291;font-weight:bold}
    .supabase-auth-dialog .profile-row{padding:14px 0;border-top:1px solid #46516a;overflow-wrap:anywhere}
    .supabase-auth-dialog select{display:block;width:100%;min-height:44px;background:#161f30;color:white;font-size:16px;margin-top:6px}
    .supabase-auth-dialog h2{margin:0 0 8px;color:#f7f5ef;font-family:Georgia,serif}
    .supabase-auth-dialog p{color:#b4bdc9}
    .supabase-auth-dialog label{display:block;margin:16px 0 6px;color:#f7f5ef;font-size:13px;font-weight:800}
    .supabase-auth-dialog input{
      box-sizing:border-box;width:100%;min-height:46px;padding:10px 12px;border:1px solid #343d50;border-radius:10px;
      color:#f7f5ef;background:#0d1320;font:inherit;outline:none
    }
    .supabase-auth-dialog input:focus{border-color:#d8b565;box-shadow:0 0 0 3px rgba(216,181,101,.14)}
    .supabase-auth-dialog .supabase-auth-code{font-size:22px;letter-spacing:.18em;text-align:center;font-variant-numeric:tabular-nums}
    .supabase-auth-actions{display:flex;flex-wrap:wrap;gap:9px;margin-top:17px}
    .supabase-auth-actions button{
      min-height:44px;padding:10px 14px;border:1px solid #343d50;border-radius:10px;
      color:#f1d892;background:#191f31;font-weight:850;cursor:pointer
    }
    .supabase-auth-actions button.primary{color:#080c16;border-color:#d8b565;background:#d8b565}
    .supabase-auth-actions button:disabled{opacity:.55;cursor:wait}
    .supabase-auth-status{
      margin:14px 0 0;padding:11px 12px;border:1px solid #2a3141;border-radius:11px;
      color:#c7cfda;background:#0d1320;font-size:13px;line-height:1.45
    }
    .supabase-auth-membership{margin:10px 0 0;padding:0;list-style:none}
    .supabase-auth-membership li{margin:7px 0;padding:9px 10px;border-radius:9px;background:#191f31;color:#e6e8e5}
    .supabase-auth-email{color:#f1d892;font-weight:800;overflow-wrap:anywhere}
    .supabase-auth-footnote{font-size:11px;color:#8f99a8!important}
  `;
  document.head.appendChild(style);
}

function ensureUi() {
  ensureStyles();
  const tools = document.getElementById('appTools');
  if (tools && !document.getElementById('supabaseAccountButton')) {
    accountButton = document.createElement('button');
    accountButton.id = 'supabaseAccountButton';
    accountButton.type = 'button';
    accountButton.textContent = '👤';
    accountButton.setAttribute('aria-label', 'Account');
    accountButton.title = 'Account';
    accountButton.addEventListener('click', openAccount);
    tools.appendChild(accountButton);
  } else {
    accountButton = document.getElementById('supabaseAccountButton');
  }

  if (!document.getElementById('supabaseAuthOverlay')) {
    overlay = document.createElement('div');
    overlay.id = 'supabaseAuthOverlay';
    overlay.className = 'supabase-auth-overlay';
    overlay.hidden = true;
    overlay.innerHTML = '<section class="supabase-auth-dialog" role="dialog" aria-modal="true" aria-labelledby="supabaseAuthTitle" id="supabaseAuthDialog"></section>';
    overlay.addEventListener('click', event => {
      if (event.target === overlay) closeAccount();
    });
    document.body.appendChild(overlay);
  } else {
    overlay = document.getElementById('supabaseAuthOverlay');
  }
  dialog = document.getElementById('supabaseAuthDialog');
  updateAccountButton();
}

function updateAccountButton() {
  if (!accountButton) return;
  const signedIn = Boolean(currentSession && currentSession.user);
  accountButton.dataset.signedIn = signedIn ? 'true' : 'false';
  accountButton.dataset.status = checkingSession ? 'Checking…' : reconnectNeeded ? 'Reconnect' : pendingEmail && !otpRequested && authMessage !== 'Signed out.' ? 'Sign in again' : 'Sign in';
  accountButton.setAttribute('aria-label', signedIn ? 'Account signed in' : accountButton.dataset.status);
  accountButton.title = signedIn ? 'Account · signed in' : 'Sign in';
}

function signedOutMarkup() {
  if (otpRequested && pendingEmail) {
    return `
      <p class="eyebrow">SUPABASE ACCOUNT</p>
      <h2 id="supabaseAuthTitle">Enter your sign-in code</h2>
      <p>We sent a one-time code to <strong class="supabase-auth-email">${esc(pendingEmail)}</strong>. Enter it here to sign in directly inside the app.</p>
      <label for="supabaseAuthCode">Verification code</label>
      <input id="supabaseAuthCode" class="supabase-auth-code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="10" placeholder="123456">
      ${authMessage ? `<div class="supabase-auth-status" role="status">${esc(authMessage)}</div>` : ''}
      <div class="supabase-auth-actions">
        <button class="primary" type="button" data-auth-action="verify-code" ${authBusy ? 'disabled' : ''}>${authBusy ? 'Verifying…' : 'Verify & sign in'}</button>
        <button type="button" data-auth-action="resend-code" ${authBusy ? 'disabled' : ''}>Resend code</button>
        <button type="button" data-auth-action="change-email" ${authBusy ? 'disabled' : ''}>Use a different email</button>
        <button type="button" data-auth-action="close">Cancel</button>
      </div>
      <p class="supabase-auth-footnote">The code is verified by Supabase. Your session stays in the PWA and is not sent into the Apps Script iframe.</p>`;
  }

  return `
    <p class="eyebrow">SUPABASE ACCOUNT</p>
    <h2 id="supabaseAuthTitle">Sign in to your vacation account</h2>
    <p>Your saved traveler only sets who you’re planning as. Sign in here with your email code to sync trip updates.</p>
    <label for="supabaseAuthEmail">Email address</label>
    <input id="supabaseAuthEmail" type="email" inputmode="email" autocomplete="email" value="${esc(pendingEmail || readLastEmail())}" placeholder="you@example.com">
    ${authMessage ? `<div class="supabase-auth-status" role="status">${esc(authMessage)}</div>` : ''}
    <div class="supabase-auth-actions">
      <button class="primary" type="button" data-auth-action="send-code" ${authBusy ? 'disabled' : ''}>${authBusy ? 'Sending…' : 'Email me a sign-in code'}</button>
      <button type="button" data-auth-action="close">Cancel</button>
    </div>
    <p class="supabase-auth-footnote">This device remembers the last email you used for convenience. The existing portal continues to work while signed out.</p>`;
}

let profileState = null;
function profileMarkup(user) {
  if (!profileState || profileState.user !== user.id || authBusy) return '';
  const data = profileState.data;
  const btn = (op, label, id = '') =>
    `<button type="button" data-profile-op="${op}" data-target="${esc(id)}">${label}</button>`;
  const actions = html => `<div class="supabase-auth-actions">${html}</div>`;
  if (!data) return '<p>Profile linking is unavailable. Refresh access to retry.</p>';
  if (data.mode === 'member') return '';
  if (data.mode === 'guest') {
    if (data.invite) return `<h3>Link your trip profile</h3>
      <p>Accept only if you are <b>${esc(data.invite.name)}</b> on the Tennessee trip. This links your verified email to the profile. Expires ${esc(new Date(data.invite.expires).toLocaleDateString())}.</p>
      ${actions(btn('accept','Accept and link',data.invite.id))}`;
    if (data.waiting) return '<p>Your request is waiting for organizer approval. Refresh access to check for an invitation.</p>';
    return `<h3>Request a profile</h3><p>For the Tennessee trip, enter the name the organizer knows you by. The organizer will see your verified email and name. No email is sent.</p>
      <label for="profile-name">Your name</label><input id="profile-name" autocomplete="name" maxlength="80">
      ${actions(btn('request','Request approval'))}`;
  }
  if (data.mode !== 'host') return '';
  const available = data.profiles.filter(p => !p.email && (!p.invite || p.expired));
  const requests = data.requests.map(r => `<section class="profile-row"><b>${esc(r.name)}</b><p>${esc(r.email)}</p>
    <label>Existing profile<select><option value="">Choose a traveler</option>${available.map(p =>
      `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>
    ${actions(btn('approve','Approve match',r.id)+btn('decline','Decline',r.id))}</section>`).join('');
  const profiles = data.profiles.map(p => `<section class="profile-row"><b>${esc(p.name)}</b>
    <p>${esc(p.email || 'No email on file')}${p.invite ? p.expired ? ' · Expired' : ' · Awaiting acceptance' : ''}</p>
    ${p.invite && !p.expired ? actions(btn('cancel','Cancel invitation',p.invite))
      : p.email ? actions(btn('invite',p.invite?'Renew invitation':'Create invitation',p.id)) : ''}</section>`).join('');
  return `<details><summary>Traveler access · ${data.requests.length} requests</summary>
    <p>Verify the name and email before approving. Invitations appear in Account for seven days. The traveler must accept. No email is sent.</p>
    ${requests}<h3>Unlinked adults</h3>${profiles || '<p>All profiles are linked.</p>'}</details>`;
}

async function profileAction(button) {
  if (authBusy || !currentSession?.user || profileState?.user !== currentSession.user.id) return;
  const op = button.dataset.profileOp;
  const target = button.dataset.target || null;
  let detail = null;
  if (op === 'request') {
    detail = dialog.querySelector('#profile-name').value.trim();
    if (!detail) return dialog.querySelector('#profile-name').focus();
  }
  if (op === 'approve') {
    const select = button.closest('section').querySelector('select');
    if (!select.value) return select.focus();
    if (!window.confirm('Approve '+select.selectedOptions[0].textContent+' for '+button.closest('section').querySelector('p').textContent+'?')) return;
    detail = select.value;
  }
  if (['decline','cancel'].includes(op) && !window.confirm('Close this request or invitation?')) return;
  const revision = ++membershipRevision;
  authBusy = true;
  authMessage = 'Saving trip access…';
  renderAccount();
  try {
    const result = await client.rpc('portal_profile', {op, target, detail});
    if (result.error || !result.data?.ok) throw new Error('Profile action unavailable');
    if (revision !== membershipRevision) return;
    await refreshMemberships(true);
  } catch {
    if (revision !== membershipRevision) return;
    authBusy = false;
    profileState = null;
    authMessage = 'Could not confirm this change. Refresh access to review the current status before retrying.';
    renderAccount();
  }
}

function renderAccount() {
  ensureUi();
  if (!dialog) return;

  if (!enabled) {
    dialog.innerHTML = `
      <p class="eyebrow">SUPABASE ACCOUNT</p>
      <h2 id="supabaseAuthTitle">Account setup is not configured</h2>
      <p>The PWA is still using the existing Apps Script portal normally.</p>
      <div class="supabase-auth-actions"><button type="button" data-auth-action="close">Close</button></div>`;
    bindDialogActions();
    return;
  }

  const user = currentSession && currentSession.user;
  if (!user) {
    dialog.innerHTML = signedOutMarkup();
  } else {
    const memberships = currentMemberships.length
      ? `<ul class="supabase-auth-membership">${currentMemberships.map(row => `<li><strong>${esc(row.role || 'traveler')}</strong>${row.traveler_id ? ' · traveler linked' : ''}</li>`).join('')}</ul>`
      : authMessage ? '' : '<div class="supabase-auth-status">Checking trip access…</div>';

    dialog.innerHTML = `
      <p class="eyebrow">SUPABASE ACCOUNT</p>
      <h2 id="supabaseAuthTitle">Signed in</h2>
      <p class="supabase-auth-email">${esc(user.email || 'Verified account')}</p>
      ${memberships}
      ${profileMarkup(user)}
      ${authMessage ? `<div class="supabase-auth-status" role="status">${esc(authMessage)}</div>` : ''}
      <div class="supabase-auth-actions">
        <button class="primary" type="button" data-auth-action="refresh" ${authBusy ? 'disabled' : ''}>Refresh access</button>
        <button type="button" data-auth-action="sign-out" ${authBusy ? 'disabled' : ''}>Sign out</button>
        <button type="button" data-auth-action="close">Close</button>
      </div>`;
  }
  bindDialogActions();
}

function bindDialogActions() {
  if (!dialog) return;
  dialog.querySelectorAll('[data-profile-op]').forEach(button => button.addEventListener('click', () => profileAction(button)));
  dialog.querySelectorAll('[data-auth-action]').forEach(button => {
    button.addEventListener('click', async () => {
      const action = button.getAttribute('data-auth-action');
      if (action === 'close') return closeAccount();
      if (action === 'send-code') return sendEmailCode();
      if (action === 'verify-code') return verifyEmailCode();
      if (action === 'resend-code') return sendEmailCode(pendingEmail);
      if (action === 'change-email') return changeEmail();
      if (action === 'sign-out') return signOut();
      if (action === 'refresh') return refreshMemberships(true);
    });
  });
}

function openAccount() {
  ensureUi();
  if (reconnectNeeded) restoreSession();
  lastFocused = document.activeElement;
  overlay.hidden = false;
  renderAccount();
  setTimeout(() => {
    const focusTarget = dialog && (dialog.querySelector('input') || dialog.querySelector('button'));
    if (focusTarget) focusTarget.focus();
  }, 0);
}

function closeAccount() {
  if (overlay) overlay.hidden = true;
  if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
}

function changeEmail() {
  clearPendingOtp();
  authMessage = '';
  renderAccount();
  setTimeout(() => {
    const input = document.getElementById('supabaseAuthEmail');
    if (input) {
      input.focus();
      input.select();
    }
  }, 0);
}

async function sendEmailCode(explicitEmail) {
  if (!client || authBusy) return;
  const input = document.getElementById('supabaseAuthEmail');
  const email = String(explicitEmail || (input && input.value) || pendingEmail || '').trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    authMessage = 'Enter a valid email address.';
    renderAccount();
    return;
  }

  saveLastEmail(email);
  authBusy = true;
  authMessage = '';
  renderAccount();
  try {
    const { error } = await client.auth.signInWithOtp({
      email,
      options: { shouldCreateUser: true }
    });
    if (error) {
      authMessage = String(error.message || 'The sign-in code could not be sent.');
      clearPendingOtp();
    } else {
      rememberPendingOtp(email);
      authMessage = 'Code sent. Check your email, then enter the code here.';
    }
  } catch (error) {
    authMessage = String(error && error.message ? error.message : 'The sign-in code could not be sent.');
    clearPendingOtp();
  } finally {
    authBusy = false;
    renderAccount();
  }
}

async function verifyEmailCode() {
  if (!client || authBusy || !pendingEmail) return;
  const input = document.getElementById('supabaseAuthCode');
  const code = String(input && input.value || '').replace(/\s+/g, '');
  if (!/^\d{6,10}$/.test(code)) {
    authMessage = 'Enter the verification code from your email.';
    renderAccount();
    return;
  }

  authBusy = true;
  authMessage = '';
  renderAccount();
  try {
    sessionRevision++;
    const result = await client.auth.verifyOtp({
      email: pendingEmail,
      token: code,
      type: 'email'
    });
    if (result.error || !result.data || !result.data.session) {
      authMessage = String(result.error && result.error.message ? result.error.message : 'That code could not be verified.');
      return;
    }

    checkingSession = false;
    currentSession = result.data.session;
    saveLastEmail(currentSession.user && currentSession.user.email ? currentSession.user.email : pendingEmail);
    clearPendingOtp();
    authMessage = '';
    reconnectNeeded = false;
    await refreshMemberships(false);
    updateAccountButton();
  } catch (error) {
    authMessage = String(error && error.message ? error.message : 'That code could not be verified.');
  } finally {
    authBusy = false;
    renderAccount();
  }
}

async function signOut() {
  if (!client || authBusy) return;
  if (currentSession && currentSession.user && currentSession.user.email) saveLastEmail(currentSession.user.email);
  authBusy = true;
  renderAccount();
  try {
    sessionRevision++;
    signingOut = true;
    const { error } = await client.auth.signOut();
    authMessage = error ? String(error.message || 'Could not sign out.') : 'Signed out.';
    if (!error) {
      currentSession = null;
      currentMemberships = [];
      clearPendingOtp();
    }
  } catch (error) {
    authMessage = String(error && error.message ? error.message : 'Could not sign out.');
  } finally {
    signingOut = false;
    authBusy = false;
    updateAccountButton();
    renderAccount();
  }
}

async function refreshMemberships(showMessage) {
  if (!client || !currentSession || !currentSession.user) {
    currentMemberships = [];
    return [];
  }

  const revision = ++membershipRevision;
  authBusy = true;
  if (showMessage) renderAccount();

  try {
    const user = currentSession.user.id;
    profileState = null;
    let profile;
    try { profile = await client.rpc('portal_profile', {op:'status'}); } catch { profile = null; }
    if (revision !== membershipRevision) return [];
    profileState = {user, data: profile?.error ? null : profile?.data};

    const membershipResult = await client
      .from('trip_members')
      .select('trip_id,traveler_id,role,active')
      .eq('auth_user_id', currentSession.user.id)
      .eq('active', true);

    if (revision !== membershipRevision) return [];
    if (membershipResult.error) {
      currentMemberships = [];
      authMessage = 'Account is signed in, but trip permissions could not be loaded yet.';
    } else {
      currentMemberships = membershipResult.data || [];
      authMessage = '';
      if (currentMemberships.length) window.dispatchEvent(new Event('vacation-trip-access-ready'));
      if (showMessage || !currentMemberships.length) {
        authMessage = currentMemberships.length
          ? 'Trip permissions refreshed.'
          : 'Account is verified. Trip access has not been linked yet.';
      }
    }
  } catch (error) {
    if (revision !== membershipRevision) return [];
    currentMemberships = [];
    authMessage = 'Could not check trip access. Try Refresh access when you’re back online.';
  } finally {
    if (revision === membershipRevision) {
      authBusy = false;
      updateAccountButton();
      if (overlay && !overlay.hidden) renderAccount();
    }
  }
  return currentMemberships;
}

async function initialize() {
  if (initialized) return;
  initialized = true;
  ensureUi();
  if (!enabled) { checkingSession = false; updateAccountButton(); return; }

  client = createClient(supabaseUrl, publishableKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true
    }
  });
  window.VacationSupabase = client;

  client.auth.onAuthStateChange((event, session) => {
    if (event === 'INITIAL_SESSION') return; // getSession below owns startup.
    sessionRevision++;
    const sameUser = session?.user && session.user.id === currentSession?.user?.id;
    if (sameUser && !reconnectNeeded) {
      currentSession = session;
      return;
    }
    applySession(session);
  });

  window.addEventListener('online', restoreSession);
  window.addEventListener('pageshow', event => { if (event.persisted) restoreSession(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') restoreSession();
  });
  await restoreSession();
}

function applySession(session, unavailable = false) {
  const wasSignedIn = Boolean(currentSession?.user);
  checkingSession = false;
  reconnectNeeded = unavailable;
  currentSession = session?.user ? session : null;
  currentMemberships = [];
  profileState = null;
  membershipRevision++;
  authBusy = false;
  if (currentSession) {
    saveLastEmail(currentSession.user.email);
    clearPendingOtp();
    authMessage = '';
    // Never await a database call from inside the SDK's auth callback.
    const revision = membershipRevision;
    setTimeout(() => {
      if (revision === membershipRevision) refreshMemberships(false);
    }, 0);
  } else if (!signingOut && !otpRequested) {
    authMessage = unavailable ? 'Could not check your account. Reconnect to the internet and try again.'
      : wasSignedIn || pendingEmail ? 'Sign in again to sync your trip.' : '';
  }
  updateAccountButton();
  if (overlay && !overlay.hidden && (wasSignedIn || currentSession)) renderAccount();
}

async function restoreSession() {
  if (!client || restoreInFlight || authBusy) return;
  restoreInFlight = true;
  const revision = sessionRevision;
  try {
    const { data, error } = await client.auth.getSession();
    if (revision !== sessionRevision || authBusy) return;
    const session = data?.session;
    if (error) {
      applySession(null, ![400, 401, 403].includes(error.status));
    } else if (session?.user && session.user.id === currentSession?.user?.id) {
      currentSession = session;
      if (!currentMemberships.length) await refreshMemberships(false);
      else window.dispatchEvent(new Event('vacation-trip-access-ready'));
    } else if (session || currentSession || checkingSession || reconnectNeeded) {
      applySession(session);
    }
  } catch {
    if (revision === sessionRevision && !authBusy) applySession(null, true);
  } finally {
    restoreInFlight = false;
  }
}

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && overlay && !overlay.hidden) closeAccount();
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initialize, { once: true });
} else {
  initialize();
}
