const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('./mz-pwa.js'), 'utf8');

function browser(permission = 'default', fail = '') {
  const requests = [], storage = new Map();
  const subscription = {endpoint:'https://example.invalid/device',keys:{auth:'test',p256dh:'key'}};
  let current;
  const pushManager = {
    async getSubscription() { return current; },
    async subscribe() { return current = subscription; }
  };
  const ctx = {
    navigator:{serviceWorker:{ready:Promise.resolve({pushManager})}},
    document:{getElementById:()=>null,querySelector:()=>null,querySelectorAll:()=>[]},
    Notification:{permission,requestPermission:async()=> 'granted'},PushManager:class {},
    matchMedia:()=>({matches:false}),console:{log(){}}, addEventListener(){},dispatchEvent(){},Event,atob,AbortController,
    setTimeout,clearTimeout,
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    async fetch(path, options) {
      const data = options.body && JSON.parse(options.body);
      requests.push({path,data});
      if (path===fail) return new Response('<html></html>',{status:200});
      return Response.json({publicKey:'YWJj',success:true,saved:true});
    }
  };
  ctx.window = ctx;
  vm.runInNewContext(source,ctx);
  return {ctx,requests,toggle:(id=12)=>ctx.toggleNotifyMe(id,'Orbit','2027-01-01')};
}

test('registers the device on demand before scheduling, and cancels by endpoint',async()=>{
  const {ctx,requests,toggle} = browser();
  assert.equal(requests.length,0);
  assert.equal(await toggle(),true);
  assert.equal(ctx.getNotifyList()[0].local,false);
  assert.equal(await toggle(),false);
  assert.equal(ctx.getNotifyList().length,0);
  assert.deepEqual(requests.map(r=>r.path),['/api/push/vapid-key','/api/push/subscribe',
    '/api/notify-movies','/api/notify-movies/remove']);
  assert.equal(requests[1].data.endpoint,requests[2].data.endpoint);
  assert.equal(requests[3].data.movieId,12);
});
test('denied permission uses only device storage, including cancellation',async()=>{
  const {ctx,requests,toggle} = browser('denied');
  await toggle();
  assert.equal(ctx.getNotifyList()[0].local,true);
  await toggle();
  assert.equal(ctx.isNotifySet(12),false);
  assert.equal(requests.length,0);
});
test('SPA responses do not masquerade as push success',async()=>{
  const {ctx,toggle} = browser('default','/api/notify-movies');
  await toggle();
  assert.equal(ctx.getNotifyList()[0].local,true);
});
test('failed cancellation keeps the reminder and concurrent saves survive',async()=>{
  const {ctx,toggle} = browser('default','/api/notify-movies/remove');
  await Promise.all([toggle(1),toggle(2)]);
  assert.equal(ctx.getNotifyList().length,2);
  await toggle(1);
  assert.equal(ctx.isNotifySet(1),true);
});
