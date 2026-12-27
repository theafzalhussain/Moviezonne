'use strict';
const http = require('node:http');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {randomBytes} = require('node:crypto');
const WebSocket = require('ws');
const {attachParty} = require('./party-node');

const secret = () => randomBytes(32).toString('hex');
const roomId = () => 'mz.'+randomBytes(16).toString('hex');
const media = {type:'tv',id:23,season:2,episode:8};
const hostKey = secret();

async function setup(t, urlOnly = false) {
  const server = http.createServer();
  const stop = attachParty(server);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base = process.env.PARTY_TEST_URL || 'http://127.0.0.1:'+server.address().port;
  const clients = [];
  t.after(() => {
    clients.forEach(c=>c.terminate());
    stop();
    server.close();
  });
  if (urlOnly) return base;
  return async (room, origin=base) => {
    const ws = new WebSocket(base.replace(/^http/,'ws')+'/api/watch-party',room,{origin});
    clients.push(ws);
    ws.write = data => ws.send(JSON.stringify(data));
    ws.expect = (op) => new Promise((resolve,reject) => {
      const fail = () => reject(Error('Disconnected before '+op));
      ws.once('close',fail);
      function read(raw) {
        const msg=JSON.parse(raw);
        if (msg.op !== op) return;
        ws.off('message',read);
        ws.off('close',fail);
        resolve(msg);
      }
      ws.on('message',read);
    });
    ws.start = data => {
      const welcome = ws.expect('welcome');
      ws.write(data);
      return welcome;
    };
    await once(ws,'open');
    return ws;
  };
}

test('two guests follow host and late join receives the current timeline', {timeout:10000}, async t=>{
  const connect = await setup(t), room = roomId();
  const host = await connect(room);
  const welcome = await host.start({op:'create',key:hostKey,media});
  assert.equal(welcome.host,true);
  const guest = await connect(room);
  const joined = await guest.start({op:'join'});
  assert.deepEqual(joined.media,media);
  assert.equal(joined.host,false);
  assert.ok(!JSON.stringify(joined).includes(hostKey));
  let rev = 0;
  for (const [op,time,playing] of [['play',1,true],['seek',71.5,true],['pause',73,false],['seek',0,false],['play',14,true]]) {
    const next = guest.expect(op);
    host.write({op,time,playing,rate:1});
    const event = await next;
    assert.equal(event.rev,++rev);
    assert.equal(event.state.time,time);
    assert.equal(event.state.playing,playing);
    assert.ok(event.now>=event.state.at);
  }
  const late = await connect(room);
  const snapshot = await late.start({op:'join'});
  assert.equal(snapshot.rev,rev);
  assert.equal(snapshot.state.time,14);
  const paused = guest.expect('pause');
  host.close();
  assert.equal((await paused).state.playing,false);
  const back = await connect(room);
  assert.equal((await back.start({op:'join',key:hostKey})).host,true);
  const closed = once(late,'close');
  back.write({op:'leave'});
  assert.equal((await closed)[0],4000);
});

test('foreign origins, unknown invitations, forged control and invalid input fail closed',{timeout:10000},async t=>{
  const connect = await setup(t), room = roomId();
  await assert.rejects(connect(room,'https://elsewhere.invalid'),/403/);
  const host = await connect(room);
  await host.start({op:'create',media,key:hostKey});
  async function refused(id,initial,next,code) {
    const ws = await connect(id);
    const closed = once(ws,'close');
    if (next) { await ws.start(initial); ws.write(next); }
    else ws.write(initial);
    assert.equal((await closed)[0],code);
  }
  await refused(roomId(),{op:'join'},null,4004);
  await refused(room,{op:'join',key:secret()},null,4001);
  await refused(room,{op:'create',media,key:secret()},null,4009);
  await refused(room,{op:'join'},{op:'play',rate:1,time:1,playing:true},4001);
  const guest=await connect(room);
  assert.equal((await guest.start({op:'join'})).rev,0);
  const closed = once(host,'close');
  host.write({op:'seek',time:-5,playing:true,rate:1});
  assert.equal((await closed)[0],4001);
});

test('room capacity and timeline stay isolated across invitations', {timeout:12000},async t=>{
  const connect = await setup(t), a = roomId(), b = roomId();
  const hostA = await connect(a), hostB = await connect(b);
  await hostA.start({op:'create',media,key:secret()});
  await hostB.start({op:'create',media:{type:'movie',id:42},key:secret()});
  const guests = [];
  for (let i=0; i<11; i++) {
    const guest = await connect(a);
    await guest.start({op:'join'});
    guests.push(guest);
  }
  const extra = await connect(a);
  const full = once(extra,'close');
  extra.write({op:'join'});
  assert.equal((await full)[0],4003);
  const synced = guests[10].expect('seek');
  hostA.write({op:'seek',time:245,rate:1,playing:false});
  assert.equal((await synced).state.time,245);
  const guestB = await connect(b);
  const snapshot = await guestB.start({op:'join'});
  assert.equal(snapshot.media.id,42);
  assert.equal(snapshot.state.time,0);
  const ended = once(guests[0],'close');
  hostA.write({op:'leave'});
  assert.equal((await ended)[0],4000);
  const live = guestB.expect('play');
  hostB.write({op:'play',time:5,rate:1,playing:true});
  assert.equal((await live).state.time,5);
});

const { io } = require('socket.io-client');
async function socketClient(t, url, id, hello) {
  const socket = io(url, {path:'/api/party-io', protocols:['mz.'+id], transports:['websocket'],
    extraHeaders:{Origin:url}, forceNew:true, reconnection:false});
  t.after(() => socket.disconnect());
  socket.next = op => new Promise(resolve => {
    const listener = msg => {
      if (msg.op===op) { socket.off('party',listener); resolve(msg); }
    };
    socket.on('party',listener);
  });
  socket.sendParty = data => socket.emit('party',data);
  const first = await new Promise((resolve,reject) => {
    socket.once('connect_error',reject);
    socket.once('party',resolve);
    socket.once('party:close',resolve);
    socket.on('connect',()=>socket.sendParty(hello));
  });
  socket.first = first;
  return socket;
}

test('Socket.IO rooms sync over the same code from different clients',{timeout:10000},async t=>{
  const base = await setup(t, true);
  const room = 'F2H68V5K7T';
  const host = await socketClient(t,base,room,{op:'create',media,key:hostKey,name:'Host'});
  assert.equal(host.first.host,true);
  const guest = await socketClient(t,base,room,{op:'join',name:'Dev'});
  assert.equal(guest.first.host,false);
  for (const [op,time,playing] of [['play',1,true],['seek',85,true],['pause',90,false]]) {
    const received = guest.next(op);
    host.sendParty({op,time,playing,rate:1});
    assert.equal((await received).state.time,time);
  }
  const ended = once(guest,'party:close');
  host.sendParty({op:'leave'});
  assert.equal((await ended)[0].code,4000);
});

test('Code collision, custom seats, chat, readiness, host moderation and reconnection',{timeout:12000},async t=>{
  const url=await setup(t,true);
  const id='Z4FG2XRCA3', pass=randomBytes(16).toString('hex');
  const connect=hello=>socketClient(t,url,id,hello);
  const host=await connect({op:'create',media,key:hostKey,settings:{capacity:2,title:'Friday night',theme:'mint'}});
  assert.equal((await connect({op:'create',media,key:secret()})).first.code,4009);
  const guest=await connect({op:'join',name:'Asha',pass});
  assert.equal((await connect({op:'join'})).first.code,4003);
  const ready=host.next('people');
  guest.sendParty({op:'ready',value:true});
  const list=await ready;
  assert.equal(list.members[1].ready,true);
  assert.equal(list.settings.title,'Friday night');
  assert.equal(list.settings.theme,'mint');
  assert.ok(!JSON.stringify(list).includes(pass));
  const chat=host.next('chat');
  guest.sendParty({op:'chat',host:true,name:'Spoof',text:'Hello'});
  const line=await chat;
  assert.equal(line.name,'Asha');
  assert.equal(line.host,false);
  const reaction=guest.next('reaction');
  host.sendParty({op:'reaction',text:'🍿'});
  assert.equal((await reaction).text,'🍿');
  const lock=guest.next('people');
  host.sendParty({op:'settings',settings:{locked:true,chat:false,theme:'violet'}});
  assert.equal((await lock).settings.theme,'violet');
  assert.equal((await connect({op:'join'})).first.code,4006);
  const gone=host.next('people');
  guest.disconnect();
  assert.equal((await gone).count,1);
  const back=await connect({op:'join',name:'Asha',pass});
  assert.equal(back.first.host,false);
  const removed=once(back,'party:close');
  host.sendParty({op:'remove',id:back.first.id});
  assert.equal((await removed)[0].code,4007);
  assert.equal((await connect({op:'join',pass})).first.code,4006);
  host.sendParty({op:'leave'});
});

test('Party buttons match the first six watch page players for movies and TV',()=>{
  const fs=require('node:fs'), vm=require('node:vm');
  const source=fs.readFileSync(require.resolve('./moviezone-player.js'),'utf8');
  const watch=vm.runInNewContext(source.slice(source.indexOf('const playerSources = ['),source.indexOf('let currentSourceIdx = 0;'))+
    ';playerSources',{currentModalMovie:null,isAnimeContent:()=>false});
  const orderStart=source.indexOf('const order = [',source.indexOf('function renderExternalSources('));
  const order=vm.runInNewContext(source.slice(orderStart,source.indexOf('];',orderStart)+2)+'order');
  const party=fs.readFileSync(require.resolve('./party.js'),'utf8');
  const {sources,playerURL}=vm.runInNewContext(party.slice(party.indexOf('  const sources = ['),party.indexOf('  function playerFrame('))+
    ';({sources,playerURL})');
  assert.equal(order.length,12);
  assert.deepEqual(Array.from(sources,p=>p[1]),Array.from(order.slice(0,6)));
  for (const m of [{type:'movie',id:123},media]) {
    for (const [key,name] of sources) {
      const expected=watch.find(source=>source.name===name).url(m.id,'hi',m.type,m.season,m.episode);
      assert.equal(playerURL(key,m),expected.replace('autoplay=1','autoplay=0'));
    }
  }
  assert.equal(playerURL('multi',media,{genres:[{id:16}],original_language:'ja'}),'https://vidnest.fun/tv/23/2/8');
});

test('Only the host switches the room player and late joins get the selected source',{timeout:12000},async t=>{
  const base=await setup(t,true), id='FCU6R4Z8SB';
  const host=await socketClient(t,base,id,{op:'create',media,key:hostKey});
  const guest=await socketClient(t,base,id,{op:'join'});
  assert.equal(guest.first.state.source,'omni');
  const playing=guest.next('play');
  host.sendParty({op:'play',playing:true,time:40,rate:1});
  await playing;
  for (const source of ['flicky','ultra','multi','phantom','hindi']) {
    const next=guest.next('source');
    host.sendParty({op:'source',source});
    const {state}=await next;
    assert.equal(state.source,source);
    assert.equal(state.playing,false);
    assert.ok(state.time>=40);
  }
  for (const source of ['pro','local','https://invalid.example']) {
    const invalid=host.next('notice');
    host.sendParty({op:'source',source});
    assert.equal((await invalid).text,'Unknown server.');
  }
  const late=await socketClient(t,base,id,{op:'join'});
  assert.equal(late.first.state.source,'hindi');
  const closed=once(guest,'party:close');
  guest.sendParty({op:'source',source:'multi'});
  assert.equal((await closed)[0].code,4001);
  const back=late.next('source');
  host.sendParty({op:'source',source:'omni'});
  assert.equal((await back).state.source,'omni');
  host.sendParty({op:'leave'});
});

test('host clock, bounded latency and source-specific controls survive reconnect',{timeout:12000},async t=>{
  const base=await setup(t,true), id='K767U3JVM2';
  const host=await socketClient(t,base,id,{op:'create',media,key:hostKey});
  const join={op:'join',pass:randomBytes(16).toString('hex')};
  const guest=await socketClient(t,base,id,join);
  for (const source of ['flicky','ultra','multi','phantom','hindi','omni']) {
    const selected=guest.next('source');
    host.sendParty({op:'source',source});
    const session=await selected;
    const received=guest.next('play');
    host.sendParty({op:'play',source:source==='omni'?'multi':'omni',time:999,playing:true,rate:1});
    host.sendParty({op:'play',source,time:25,playing:true,rate:1.25,sampledAt:1});
    const play=await received;
    assert.equal(play.rev,session.rev+1);
    assert.equal(play.state.source,source);
    assert.equal(play.state.time,25);
    assert.equal(play.state.controlled,true);
    assert.ok(play.now-play.state.at>=1000 && play.now-play.state.at<1250);
  }
  const clock=await guest.next('clock');
  assert.equal(clock.state.rate,1.25);
  assert.ok(clock.state.playing);
  guest.disconnect();
  host.sendParty({op:'seek',source:'omni',time:110,playing:true,rate:1});
  const barrier=host.next('pong');
  host.sendParty({op:'ping',sent:0});
  await barrier;
  const back=await socketClient(t,base,id,join);
  assert.equal(back.first.state.time,110);
  assert.equal(back.first.state.playing,true);
  const pause=back.next('pause');
  host.sendParty({op:'pause',source:'omni',time:115,playing:false,rate:1});
  assert.equal((await pause).state.time,115);
  host.sendParty({op:'leave'});
});

test('typing is room scoped, ignores forged names and drafts, and respects chat settings',{timeout:8000},async t=>{
  const base=await setup(t,true), id='KD6UF7BZHY';
  const host=await socketClient(t,base,id,{op:'create',media,key:hostKey});
  const guest=await socketClient(t,base,id,{op:'join',name:'Dev'});
  const seen=[];
  host.on('party',msg=>{ if (msg.op==='typing') seen.push(msg); });
  const typing=host.next('typing');
  guest.sendParty({op:'typing',value:true,name:'Host',text:'private draft',id:host.first.id});
  const event=await typing;
  assert.equal(event.name,'Dev');
  assert.equal(event.id,guest.first.id);
  assert.equal(event.text,undefined);
  const stopped=host.next('typing');
  guest.sendParty({op:'typing',value:false});
  assert.equal((await stopped).value,false);
  const disabled=guest.next('people');
  host.sendParty({op:'settings',settings:{chat:false}});
  await disabled;
  await new Promise(resolve=>setTimeout(resolve,500));
  const barrier=host.next('reaction');
  guest.sendParty({op:'typing',value:true});
  guest.sendParty({op:'reaction',text:'🔥'});
  await barrier;
  assert.equal(seen.length,2);
  host.sendParty({op:'leave'});
});

test('guest playback gently corrects drift and skips straight to the host after a stall',()=>{
  const fs=require('node:fs'), vm=require('node:vm');
  const partyVideo=vm.runInNewContext(fs.readFileSync(require.resolve('./party-bridge/media.js'),'utf8')+
    '\npartyVideo',{AbortController,performance});
  const video=Object.assign(new EventTarget(),{
    readyState:4,currentTime:50,duration:120,paused:false,playbackRate:1,
    pause(){this.paused=true;},play(){this.paused=false;return Promise.resolve();}
  });
  const player=partyVideo(video,()=>{},assert.fail);
  const follow=(time,playing=true,force=false)=>player.apply({time,playing,rate:1},force);
  follow(50.3);
  assert.equal(video.playbackRate,1.04);
  assert.equal(video.currentTime,50);
  follow(49.8);
  assert.equal(video.playbackRate,.96);
  follow(50.02);
  assert.equal(video.playbackRate,1);
  video.dispatchEvent(new Event('waiting'));
  assert.equal(player.read().playing,false);
  video.dispatchEvent(new Event('canplay'));
  follow(65);
  assert.equal(video.currentTime,65);
  follow(13,false,true);
  assert.equal(video.currentTime,13);
  assert.equal(video.paused,true);
  follow(13,true,true);
  assert.equal(video.paused,false);
  player.stop();
});

test('voice seats are capped at five, server-side, and release when people go',{timeout:15000},async t=>{
  const connect = await setup(t), room = roomId();
  const wait = ms => new Promise(r=>setTimeout(r,ms));

  const host = await connect(room);
  await host.start({op:'create',key:hostKey,media});
  const guests = [];
  for (let i=0;i<5;i++) {
    const guest = await connect(room);
    await guest.start({op:'join',name:'Guest '+i});
    guests.push(guest);
  }

  // Five seats fill in order and every participant sees the same roster.
  const seated = [host,...guests.slice(0,4)];
  for (const [i,ws] of seated.entries()) {
    const mine = ws.expect('call'), theirs = guests[4].expect('call');
    ws.write({op:'call',value:true});
    const msg = await mine;
    assert.equal(msg.seats,5);
    assert.equal(msg.members.length,i+1);
    assert.deepEqual((await theirs).members.map(m=>m.id),msg.members.map(m=>m.id));
    // The roster carries the room's own member ids. Nothing else is published,
    // so a room can never be used to smuggle text through it.
    assert.ok(msg.members.every(m=>Number.isInteger(m.id) && typeof m.name==='string'
      && typeof m.cam==='boolean' && Object.keys(m).length===3),JSON.stringify(msg.members));
  }

  // The sixth person is refused by the room, not by their own browser.
  const refusal = guests[4].expect('notice');
  guests[4].write({op:'call',value:true});
  assert.match((await refusal).text,/full \(5 of 5\)/);

  // Garbage is dropped without closing the socket: an unknown shape used to
  // fall through to the host-only branch and disconnect the guest.
  await wait(420);
  guests[4].write({op:'call',value:'yes'});
  const echo = guests[4].expect('chat');
  guests[4].write({op:'chat',text:'still here'});
  assert.equal((await echo).text,'still here');

  // Leaving the call frees the seat for the person who was turned away.
  const freed = guests[4].expect('call');
  guests[0].write({op:'call',value:false});
  assert.equal((await freed).members.length,4);
  await wait(420);
  const rejoined = host.expect('call');
  guests[4].write({op:'call',value:true});
  const after = await rejoined;
  assert.equal(after.members.length,5);
  const mine5 = after.members.find(m=>m.name==='Guest 4');
  assert.ok(mine5,JSON.stringify(after.members));

  // The camera flag rides along so tiles never guess from the frame data.
  assert.equal(mine5.cam,false);
  await wait(420);
  const lit = host.expect('call');
  guests[4].write({op:'call',value:true,cam:true});
  assert.equal((await lit).members.find(m=>m.name==='Guest 4').cam,true);

  // Dropping the connection clears the tile without an ICE timeout.
  const departed = host.expect('call');
  guests[4].terminate();
  assert.equal((await departed).members.length,4);
});

test('a call in progress reaches people who arrive after it started',{timeout:15000},async t=>{
  const connect = await setup(t), room = roomId();

  const host = await connect(room);
  await host.start({op:'create',key:hostKey,media});
  const caller = await connect(room);
  await caller.start({op:'join',name:'Caller'});

  // Nobody is in a call yet, so an arrival gets no call roster at all: an
  // empty one would be indistinguishable from a call that just ended.
  const quiet = await connect(room);
  const silence = new Promise(resolve => {
    quiet.on('message',raw => { if (JSON.parse(raw).op==='call') resolve('rang'); });
    setTimeout(()=>resolve('quiet'),600);
  });
  await quiet.start({op:'join',name:'Early'});
  assert.equal(await silence,'quiet');

  const seated = quiet.expect('call');
  caller.write({op:'call',value:true,cam:true});
  const live = await seated;
  // Everybody in the ROOM hears about it, not only the people in the call:
  // this broadcast is what the browser turns into an incoming call, and it
  // carries no `ongoing` flag because the call is being placed right now.
  assert.equal(live.members.length,1);
  assert.equal(live.members[0].name,'Caller');
  assert.equal(live.members[0].cam,true);
  assert.equal(live.ongoing,undefined);

  // Somebody who opens the room while that call runs is told on arrival, and
  // the roster is marked as the state they walked into so their browser shows
  // an invitation instead of ringing for a call nobody just placed.
  const late = await connect(room);
  const snapshot = late.expect('call');
  await late.start({op:'join',name:'Late'});
  const current = await snapshot;
  assert.equal(current.ongoing,true);
  assert.equal(current.seats,5);
  assert.deepEqual(current.members.map(m=>m.name),['Caller']);
  // Still only the public member shape, snapshot or broadcast.
  assert.ok(current.members.every(m=>Number.isInteger(m.id) && typeof m.name==='string'
    && typeof m.cam==='boolean' && Object.keys(m).length===3),JSON.stringify(current.members));

  // And when the last person leaves the call the room publishes the empty
  // roster, which is what stops a ring and clears the invitation everywhere.
  const over = late.expect('call');
  caller.write({op:'call',value:false});
  assert.deepEqual((await over).members,[]);
});

test('signalling is relayed only between two seated participants',{timeout:15000},async t=>{
  const connect = await setup(t), room = roomId();
  const wait = ms => new Promise(r=>setTimeout(r,ms));

  const host = await connect(room);
  const hostSeat = (await host.start({op:'create',key:hostKey,media})).id;
  const guest = await connect(room);
  const guestSeat = (await guest.start({op:'join',name:'Guest'})).id;
  const bystander = await connect(room);
  await bystander.start({op:'join',name:'Bystander'});

  // A signal before either side holds a seat goes nowhere.
  host.write({op:'signal',to:guestSeat,data:{kind:'offer',sdp:'v=0'}});

  let seen = host.expect('call');
  host.write({op:'call',value:true});
  await seen;
  seen = host.expect('call');
  guest.write({op:'call',value:true});
  assert.equal((await seen).members.length,2);

  // A full session description is far larger than the 1024 bytes the room
  // allows for chat and playback, and has to survive the trip intact.
  const sdp = 'v=0\r\n' + 'a=filler:' + 'x'.repeat(6000) + '\r\n';
  assert.ok(sdp.length > 1024);
  let inbox = guest.expect('signal');
  host.write({op:'signal',to:guestSeat,data:{kind:'offer',sdp}});
  const offer = await inbox;
  assert.equal(offer.from,hostSeat);
  assert.equal(offer.data.sdp,sdp);
  assert.equal(offer.data.kind,'offer');

  // And back the other way, with a batch of candidates.
  inbox = host.expect('signal');
  guest.write({op:'signal',to:hostSeat,data:{kind:'ice',list:[{candidate:'a'},{candidate:'b'}]}});
  const ice = await inbox;
  assert.equal(ice.from,guestSeat);
  assert.deepEqual(ice.data.list.map(c=>c.candidate),['a','b']);

  // Somebody in the room but not in the call cannot be signalled, and cannot
  // signal in: the relay is not a general-purpose message channel.
  bystander.write({op:'signal',to:hostSeat,data:{kind:'offer',sdp:'v=0'}});
  host.write({op:'signal',to:9999,data:{kind:'offer',sdp:'v=0'}});
  await wait(250);
  const alive = host.expect('chat');
  host.write({op:'chat',text:'relay intact'});
  assert.equal((await alive).text,'relay intact');

  // Oversized frames still fail closed, even on the signalling op.
  const over = await connect(room);
  await over.start({op:'join',name:'Over'});
  const closed = new Promise(r=>over.once('close',(code)=>r(code)));
  over.write({op:'signal',to:hostSeat,data:{kind:'offer',sdp:'x'.repeat(20000)}});
  assert.ok(await closed);
});

test('chat and playback stay capped at 1024 bytes even though signalling is larger',
  {timeout:10000},async t=>{
  const connect = await setup(t), room = roomId();
  const host = await connect(room);
  await host.start({op:'create',key:hostKey,media});
  const closed = new Promise(r=>host.once('close',(code)=>r(code)));
  // Well under the signalling ceiling, well over the chat one.
  host.write({op:'chat',text:'x'.repeat(4000)});
  assert.ok(await closed);
});
