'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const read = name => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', name), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function test() {
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {readyState:'loading'});
  const button = {dataset:{}, setAttribute(){}};
  let session = null, change, ready = 0;
  const userSession = {user:{id:'a',email:'test@example.org'}};
  const client = {
    auth:{
      onAuthStateChange(fn){ change = fn; },
      async getSession(){ return {data:{session}}; }
    },
    async rpc(){return {};},
    from(){return {select(){return {eq(){return {eq(){return {data:[{role:'traveler'}]};}};}};}};}
  };
  window.VACATION_PORTAL_CONFIG = {supabaseUrl:'https://example.org',supabasePublishableKey:'test'};
  window.addEventListener('vacation-trip-access-ready', () => ready++);
  const ctx = vm.createContext({window,document,button,Event,createClient:()=>client,setTimeout:setImmediate,console});
  const run = source => vm.runInContext(source,ctx);
  run(read('supabase-auth.js').replace(/^import .*$/m,''));
  await run('ensureUi = () => {accountButton = button;}; initialize()');
  assert.equal(button.dataset.status,'Sign in');
  session = userSession;
  window.dispatchEvent(new Event('online'));
  await tick(); await tick();
  assert.equal(ready,1);
  assert.equal(button.dataset.signedIn,'true');
  let finish;
  client.rpc = () => new Promise(resolve => {finish=resolve;});
  const pending = run('refreshMemberships(false)');
  session = null;
  change('SIGNED_OUT',null);
  finish({});
  await pending;
  assert.equal(run('currentMemberships.length'),0);
  assert.equal(button.dataset.signedIn,'false');
  assert.match(run('authMessage'),/Sign in again/);
  assert.equal(ready,1);

  const requests = [];
  const top = {postMessage(msg){requests.push(msg);}};
  const frame = Object.assign(new EventTarget(), {top,parent:top});
  const messages = [];
  const planner = vm.createContext({window:frame,document,DATA:{deferredLoaded:true,itinerary:[]},
    currentView:'itinerary',toast:m=>messages.push(m), p2PlannerEnsureSocialData_(){},
    setTimeout(){return 1;},clearTimeout(){}});
  for(const file of ['Client_UI_Foundation.html','Client_Supabase_Itinerary_Bridge.html']){
    vm.runInContext(read(file).replace(/<\/?script>/g,''),planner);
  }
  const send = (source,data) => frame.dispatchEvent(Object.assign(new Event('message'),{source,data}));
  planner.p2PlannerEnsureSocialData_();
  send(top,{type:'vacation-portal-supabase-domain-response',requestId:requests[0].requestId,
    ok:false,error:{primary:true,code:'not_signed_in'}});
  await tick();
  assert.match(messages[0],/Tap 👤 to sign in/);
  const hint = {type:'vacation-itinerary-retry'};
  send({},hint);
  assert.equal(requests.length,1);
  send(top,hint);
  assert.deepEqual(requests.map(x=>x.operation),['itinerary.read','itinerary.read']);
  console.log('PASS account restore, stale membership, fallback notice and retry');
}
test().catch(error=>{console.error(error);process.exitCode=1;});
