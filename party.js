(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const launch = /^#(movie|tv)\/([1-9]\d{0,9})(?:\/([1-9]\d{0,3})\/([1-9]\d{0,4}))?$/.exec(location.hash);
  const media = launch && (launch[1]==='tv')===!!launch[3] ?
    {type:launch[1], id:+launch[2], season:+launch[3], episode:+launch[4]} : null;
  let creating = !!media, room, storage, key, url, host, attempts=0;
  function parseCode(input) {
    let value=input.trim();
    if (value.includes('#join=')) value=value.split('#join=').pop();
    if (/^[a-f0-9]{32}$/.test(value)) return value;
    value=value.replace(/[\s-]/g,'').toUpperCase();
    return /^[A-HJ-NP-Z2-9]{10}$/.test(value) ? value : '';
  }
  const pretty = code => code.length===10 ? code.slice(0,5)+'-'+code.slice(5) : code;
  function stored(k) { try { return sessionStorage.getItem(k) || undefined; } catch {} }
  function save(k,v) { try { sessionStorage.setItem(k,v); } catch {} }
  $('name').value=stored('mz-party-name') || '';
  $('code').value=pretty(parseCode(location.hash));
  function lobby() {
    $('joinFields').hidden=creating;
    $('createFields').hidden=!creating;
    $('switch').hidden=!media;
    $('switch').textContent=creating?'Join with a code instead':'Create a room instead';
    $('headline').textContent=creating?'Host a watch party':'Join a watch party';
    $('intro').textContent=creating?'Set the mood and invite your friends. You control playback.':
      'Enter your room code or paste an invite link to watch together.';
    $('start').textContent=creating?'Create room':'Join room';
    $('start').disabled=false;
    $('error').hidden=true;
  }
  $('switch').onclick=()=>{ creating=!creating; lobby(); };
  $('setup').onchange=()=>{ if (creating) document.body.dataset.theme=$('setup').elements.theme.value; };
  lobby();
  let sync, adapter, videoURL, current, previous, lastSent = 0, lastCorrection = 0, hostOnline = true;
  let restoreHost = false, waiting = false, blocked = false, displayed = false;
  const status = text => { $('status').textContent = text; };
  const promptPlay = () => {
    blocked = true;
    status('Press play inside the player to enable playback.');
  };
  let toastTimer;
  function notice(text) {
    $('notice').textContent=text;
    $('notice').hidden=false;
    clearTimeout(toastTimer);
    toastTimer=setTimeout(()=>$('notice').hidden=true,3000);
  }
  function presence(msg) {
    const settings=msg.settings;
    document.body.dataset.theme=settings.theme;
    $('roomTitle').textContent=settings.title;
    $('privacy').textContent=settings.locked?'Locked':'Invite only';
    $('locked').checked=settings.locked;
    $('allowChat').checked=settings.chat;
    $('style').value=settings.theme;
    $('message').placeholder=settings.chat?'Say something…':'Chat disabled by host';
    $('message').disabled=$('compose').querySelector('button').disabled=!settings.chat;
    $('members').replaceChildren(...msg.members.map(person=>{
      const tag=document.createElement('span');
      tag.textContent=(person.host?'★ ':'')+person.name+(person.id===sync.id?' (you)':'')+(person.ready?' ✓':'');
      tag.classList.toggle('ready',person.ready);
      if (host && !person.host) {
        const remove=document.createElement('button');
        remove.textContent='×';
        remove.title='Remove '+person.name;
        remove.setAttribute('aria-label',remove.title);
        remove.onclick=()=>{
          if (confirm('Remove '+person.name+' from this room? Lock the room to prevent new joins.')) {
            sync.send({op:'remove',id:person.id});
          }
        };
        tag.appendChild(remove);
      }
      if (person.id===sync.id) {
        $('ready').setAttribute('aria-pressed',String(person.ready));
        $('ready').textContent=person.ready?'Ready ✓':"I'm ready";
      }
      return tag;
    }));
    $('readyCount').textContent=msg.members.filter(p=>p.ready).length+' of '+msg.count+' ready';
    $('people').textContent=msg.count+' / '+settings.capacity+' seats filled';
  }
  function addMessage(msg) {
    const list=$('messages');
    const nearEnd=list.scrollHeight-list.scrollTop-list.clientHeight < 50;
    const line=document.createElement('div'), author=document.createElement('b');
    author.textContent=(msg.host?'★ ':'')+msg.name;
    line.append(author,document.createTextNode('  '+msg.text));
    if (msg.op==='reaction') line.className='reaction';
    list.append(line);
    if (list.childElementCount>80) list.firstElementChild.remove();
    if (nearEnd || msg.id===sync.id) list.scrollTop=list.scrollHeight;
  }

  function updatePlayback(force = false) {
    if (!adapter || !sync.ready || !sync.state || roomSource!=='omni') return;
    const target = {...sync.state, time:sync.target()};
    if (blocked && target.playing && !force) return;
    lastCorrection = performance.now();
    adapter.apply(target, force ? .15 : (target.playing ? 1.25 : .35));
  }

  function report(state, event) {
    if (roomSource!=='omni' || !sync.ready || !Number.isFinite(state.time) || state.time < 0 || state.rate < .25 || state.rate > 4) return;
    const now = performance.now();
    if (state.playing) blocked = false;
    if (!host) {
      const target = sync.state;
      const off = Math.abs(sync.target()-state.time);
      const mismatch = state.playing !== target.playing || target.rate !== state.rate || off > (target.playing ? 1.25 : .35);
      if (event === 'loadedmetadata' || event === 'ready' || (mismatch && now-lastCorrection > 650)) {
        updatePlayback(event === 'loadedmetadata' || event === 'ready');
      }
      if (!mismatch && hostOnline) status(target.playing ? 'Playing with host' : 'Paused by host');
      return;
    }
    if (restoreHost) {
      restoreHost = false;
      updatePlayback(true);
      status('Room restored. Press play to resume.');
      return;
    }
    if (event === 'waiting') waiting = true;
    else if (event === 'playing' || event === 'pause' || event === 'seeked') waiting = false;
    if (waiting) state.playing = false;
    const before = previous;
    previous = {...state, at:now};
    const predicted = before && before.time + (before.playing ? (now-before.at)/1000*before.rate : 0);
    let op = 'sync';
    if (!before || before.playing !== state.playing) op = state.playing ? 'play' : 'pause';
    else if (event === 'seeked' || Math.abs(predicted-state.time) > .65) op = 'seek';
    else if (state.rate === before.rate && now-lastSent < 4000) return;
    lastSent = now;
    sync.update(op, state);
    status(waiting ? 'Buffering' : state.playing ? 'Playing for everyone' : 'Paused for everyone');
  }

  // Match the first six displayed servers on the watch page, including
  // MultiLang's S6 position and Hindi Dub's dedicated Hindi provider.
  const sources = [
    ['omni','OmniPlay 4K'], ['flicky','Flicky Stream'], ['ultra','4K Ultra HD'],
    ['multi','MultiLang HD'], ['phantom','Phantom Multi'], ['hindi','Hindi Dub 4K']
  ];
  let roomSource='omni', activeSource, titleData, mediaDetails;
  const sourceName = id => sources.find(([key])=>key===id)?.[1];

  function playerURL(key,m,data) {
    const path=m.type+'/'+m.id+(m.type==='tv'?'/'+m.season+'/'+m.episode:'');
    switch (key) {
      case 'omni': return 'https://embed.vidrift.net/embed/'+path+'?autoplay=0&brandColor=ffc107';
      case 'flicky': return 'https://player.vidzee.wtf/embed/'+path;
      case 'ultra': return 'https://www.viduki.net/2/'+path;
      case 'multi': {
        const anime=['ja','zh','ko'].includes(data?.original_language) &&
          data.genres?.some(g=>g.id===16 || g.id===10762);
        if (!anime) return 'https://ollyembed.pages.dev/'+path+'?server=06';
        let id;
        try { id=Number(localStorage.getItem('mz_anilist_'+m.type+'-'+m.id+'-s'+(m.season || 1))); } catch {}
        return Number.isSafeInteger(id) && id>0
          ? 'https://vidnest.fun/anime/'+id+'/'+(m.episode || 1)+'/hindi'
          : 'https://vidnest.fun/'+path;
      }
      case 'phantom': return 'https://screenscape.me/embed?tmdb='+m.id+'&type='+m.type+
        (m.type==='tv'?'&s='+m.season+'&e='+m.episode:'')+'&lan=hindi';
      case 'hindi': return 'https://vidstuck.cc/embed/'+path+'?server=centaurus&dubLang=hi';
    }
  }

  function playerFrame(key,m) {
    const frame = document.createElement('iframe');
    frame.title = 'MovieZone · '+sourceName(key);
    frame.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
    frame.allowFullscreen = true;
    frame.referrerPolicy = key==='omni'?'origin':'no-referrer';
    frame.src = playerURL(key,m,titleData);
    return frame;
  }

  function omniPlayer(m) {
    const origin = 'https://embed.vidrift.net';
    const frame = playerFrame('omni',m);
    let observed, requested = 0;
    function send(command, args) {
      frame.contentWindow?.postMessage({type:'vidrift:'+command, ...args}, origin);
    }
    function receive(e) {
      if (e.origin !== origin || e.source !== frame.contentWindow) return;
      const d = e.data;
      if (!d || typeof d.type !== 'string' || !d.type.startsWith('vidrift:')) return;
      const kind = d.type.slice(8);
      if (kind === 'command-error') {
        if (String(d.command).includes('play')) promptPlay();
        else status('Player could not apply a control. Try syncing again.');
        return;
      }
      if (kind === 'wont-play' || kind === 'unreleased' || kind === 'episode' ||
          (d.tmdbId && +d.tmdbId !== m.id) ||
          (m.type === 'tv' && ((d.season && +d.season !== m.season) || (d.episode && +d.episode !== m.episode)))) {
        if (host) sync.update('pause',{time:observed?.time || 0, playing:false});
        resetPlayer();
        status(kind === 'episode' ? 'Start a new room for another episode.' : 'Player unavailable. See playback options below.');
        return;
      }
      if (!['state','paused','unpaused','progress','ended'].includes(kind)) return;
      if (kind === 'state' && typeof d.paused !== 'boolean') return;
      const time = d.currentTime ?? observed?.time;
      if (!Number.isFinite(time)) return;
      const ready = !observed;
      observed = {time, rate:Number(d.speed) || observed?.rate || 1,
        playing:kind==='state' ? !d.paused : kind==='unpaused' || kind==='progress'};
      report(observed, ready ? 'ready' : kind);
    }
    window.addEventListener('message', receive);
    frame.onload = () => {
      send('get-state');
      if (!host) updatePlayback(true);
    };
    $('screen').replaceChildren(frame);
    // The state subscription also covers manual timeline changes. Request a
    // fresh sample when a provider only sends progress every five seconds.
    const sample = setInterval(() => {
      if (sync.ready && (host || !observed)) send('get-state');
      if (!observed && ++requested === 12) status('Waiting for the player. Check playback options below.');
    }, 1000);
    return {
      apply(state, tolerance) {
        if (!observed || Math.abs(observed.time-state.time)>tolerance) send('resume',{currentTime:state.time});
        if (observed && observed.rate !== state.rate) send('set',{speed:state.rate});
        if (!observed || state.playing !== observed.playing) send(state.playing ? 'play' : 'pause');
      },
      stop() {
        clearInterval(sample);
        window.removeEventListener('message', receive);
        frame.remove();
      }
    };
  }

  function resetPlayer() {
    adapter?.stop();
    adapter = previous = null;
    waiting = blocked = false;
    $('screen').replaceChildren();
    if (videoURL) URL.revokeObjectURL(videoURL);
    videoURL = null;
    activeSource=null;
    $('embed').hidden = false;
    renderSources();
  }

  function renderSources() {
    const other = activeSource && activeSource!==roomSource;
    const manual = roomSource!=='omni' || (activeSource && !['omni','local'].includes(activeSource));
    $('follow').hidden=host || !other;
    $('resync').hidden=host || manual || !activeSource;
    for (const button of $('sources').children) {
      button.setAttribute('aria-pressed',String(activeSource===button.dataset.source));
    }
    $('sourceNote').textContent=host
      ? 'Your choice sets the room server. Only OmniPlay supports automatic playback sync here.'
      : 'Host server · '+sourceName(roomSource)+'. Your own selection applies only to this device.';
    if (manual) status('Manual playback · Play, pause and seek on each device.');
  }

  async function useEmbed(key=roomSource) {
    if (!sourceName(key)) return;
    resetPlayer();
    activeSource=key;
    $('embed').hidden=true;
    renderSources();
    if (key==='omni') {
      if (roomSource==='omni') status('Connecting to OmniPlay…');
      adapter=omniPlayer(current);
    } else {
      if (key==='multi' && !titleData) {
        await Promise.race([mediaDetails,new Promise(resolve=>setTimeout(resolve,1200))]);
        if (activeSource!==key) return;
      }
      $('screen').replaceChildren(playerFrame(key,current));
    }
  }

  function roomPlayer(source) {
    const next=sourceName(source)?source:'omni';
    if (next===roomSource) return;
    const follow=host || !activeSource || activeSource===roomSource;
    roomSource=next;
    if (follow) {
      restoreHost=host && next==='omni' && sync.state.time>0;
      useEmbed(next);
    } else {
      renderSources();
      if (next==='omni') updatePlayback(true);
    }
  }

  for (const [id,name] of sources) {
    const button=document.createElement('button');
    button.type='button';
    button.dataset.source=id;
    const label=document.createElement('small');
    label.textContent=id==='omni'?'Auto sync':'Manual';
    button.append(name,label);
    button.onclick=()=>{
      if (!sync.ready) return notice('Wait for the room to reconnect.');
      if (host && roomSource!==id) sync.send({op:'source',source:id});
      else if (activeSource!==id) useEmbed(id);
    };
    $('sources').append(button);
  }
  $('follow').onclick=()=>useEmbed();

  function enter(msg) {
    current = msg.media;
    roomSource=sourceName(msg.state.source)?msg.state.source:'omni';
    restoreHost = host && msg.rev > 0;
    $('lobby').hidden = true;
    $('room').hidden = false;
    $('resync').hidden = host;
    $('admin').hidden=!host;
    $('roomCode').textContent=pretty(room);
    $('link').value=url;
    const invitation='Join my MovieZone watch party · '+pretty(room)+'\n'+url;
    $('whatsapp').href='https://wa.me/?text='+encodeURIComponent(invitation);
    $('mail').href='mailto:?subject=MovieZone%20Watch%20Party&body='+encodeURIComponent(invitation);
    $('role').textContent = host ? 'Watch party · You’re hosting' : 'Watch party · Guest';
    $('leave').textContent = host ? 'End party' : 'Leave room';
    const suffix = current.type==='tv' ? ' · S'+current.season+' E'+current.episode : '';
    $('title').textContent = (current.type==='tv'?'Series':'Movie')+' #'+current.id+suffix;
    mediaDetails=fetch('/api/tmdb/'+current.type+'/'+current.id+'?language=en-US')
      .then(r => r.ok ? r.json() : null).then(data => {
        titleData=data;
        if (data?.title || data?.name) $('title').textContent = (data.title || data.name)+suffix;
      }).catch(()=>{});
    if (host) {
      try { sessionStorage.setItem(storage, key); } catch {}
    }
    history.replaceState(null,'',url);
    displayed = true;
    useEmbed();
  }

  function finish(text) {
    resetPlayer();
    try { sessionStorage.removeItem(storage); } catch {}
    $('room').hidden = true;
    $('lobby').hidden = false;
    $('start').hidden = true;
    $('setup').hidden=true;
    $('switch').hidden=true;
    $('headline').textContent = 'Party closed';
    $('intro').textContent = text;
    $('connection').textContent = 'Offline';
    $('connection').classList.remove('live');
  }

  function onEvent(msg) {
    if (msg.op === 'closed') {
      if (displayed) return finish(msg.reason);
      if (creating && msg.code===4009 && ++attempts<4) return connect();
      $('connection').textContent='Watch Party';
      $('start').disabled=$('switch').disabled=false;
      $('error').hidden=false;
      $('error').textContent=msg.reason;
      return;
    }
    if (msg.op==='notice') return notice(msg.text);
    if (msg.op==='chat' || msg.op==='reaction') return addMessage(msg);
    if (msg.op === 'offline') {
      if (displayed) status('Reconnecting to the room…');
      $('connection').textContent = 'Reconnecting…';
      $('connection').classList.remove('live');
      adapter?.apply({time:sync.target(), playing:false, rate:1}, Infinity);
      return;
    }
    if (msg.op === 'welcome') {
      $('connection').textContent = 'Connected';
      $('connection').classList.add('live');
      if (!displayed) enter(msg);
      else {
        roomPlayer(msg.state.source);
        updatePlayback(true);
      }
    } else if (msg.op==='source') {
      roomPlayer(msg.state.source);
    } else if (msg.op === 'people') {
      hostOnline = msg.online;
      presence(msg);
      if (roomSource!=='omni' || (activeSource && !['omni','local'].includes(activeSource))) renderSources();
      else if (!hostOnline) status('Host disconnected. Waiting for them to return…');
      else if (!host && !blocked) status(sync.state.playing ? 'Following host' : 'Paused by host');
    } else if (msg.state && !host && hostOnline) {
      updatePlayback(['seek','play','pause'].includes(msg.op));
    }
  }

  function connect() {
    room=creating?PartySync.code():parseCode($('code').value);
    if (!room) {
      $('error').hidden=false;
      $('error').textContent='Enter the 10-character code or paste a MovieZone invite link.';
      $('code').focus();
      return;
    }
    storage='mz-party-'+room;
    key=creating?PartySync.random(32):stored(storage);
    host=!!key;
    const pass=stored(storage+'-guest') || PartySync.random();
    if (!host) save(storage+'-guest',pass);
    url=location.origin+'/party.html#join='+room;
    const settings={title:$('roomName').value.trim(),capacity:+$('capacity').value,theme:$('setup').elements.theme.value};
    $('start').disabled=$('switch').disabled=true;
    $('error').hidden=true;
    $('connection').textContent='Connecting…';
    const name=$('name').value.trim();
    save('mz-party-name',name);
    sync=new PartySync({room,key,pass,name,settings,media:creating?media:undefined,onEvent});
  }
  $('setup').onsubmit=e=>{e.preventDefault();if (!$('start').disabled) {attempts=0;connect();}};
  async function copy(value,label) {
    try {
      await navigator.clipboard.writeText(value);
      notice(label+' copied');
    } catch {
      $('sharebox').hidden=false;
      $('link').value=value;
      $('link').select();
      notice('Select and copy the highlighted text.');
    }
  }
  $('invite').onclick=()=>copy(url,'Link');
  $('copyCode').onclick=()=>copy(pretty(room),'Room code');
  $('share').onclick=async()=>{
    if (navigator.share) {
      try {
        await navigator.share({title:'MovieZone Watch Party',text:'Join my room · '+pretty(room),url});
        return;
      } catch (err) { if (err.name==='AbortError') return; }
    }
    $('link').value=url;
    $('sharebox').hidden=!$('sharebox').hidden;
  };
  $('ready').onclick=()=>sync.send({op:'ready',value:$('ready').getAttribute('aria-pressed')!=='true'});
  $('admin').onchange=()=>sync.send({op:'settings',settings:{
    locked:$('locked').checked,chat:$('allowChat').checked,theme:$('style').value
  }});
  let lastPost=0;
  function post(op,text) {
    if (!sync.ready) { notice('Wait for the room to reconnect.'); return false; }
    if (Date.now()-lastPost < 750) { notice('Give others a moment to respond.'); return false; }
    lastPost=Date.now();
    sync.send({op,text});
    return true;
  }
  $('compose').onsubmit=e=>{
    e.preventDefault();
    const text=$('message').value.trim();
    if (text && post('chat',text)) $('message').value='';
  };
  for (const text of ['👏','😂','❤️','😮','🔥','🍿']) {
    const button=document.createElement('button');
    button.textContent=text;
    button.onclick=()=>post('reaction',text);
    $('reactions').append(button);
  }
  $('resync').onclick = () => { blocked = false; updatePlayback(true); };
  $('leave').onclick = () => { sync.leave(); finish(host ? 'You ended the party.' : 'You left the room.'); };
  $('embed').onclick = () => useEmbed();
  $('file').onclick = () => $('picker').click();
  $('picker').onchange = () => {
    const file = $('picker').files[0];
    if (!file) return;
    $('picker').value = '';
    resetPlayer();
    activeSource='local';
    if (host && roomSource!=='omni') {
      roomSource='omni';
      sync.send({op:'source',source:'omni'});
    }
    renderSources();
    const video = document.createElement('video');
    video.controls = video.playsInline = true;
    videoURL = URL.createObjectURL(file);
    adapter = partyVideo(video,report,promptPlay);
    video.onerror = () => status('Unable to play this file. Choose a supported format.');
    video.src = videoURL;
    $('screen').appendChild(video);
    status('Loading video…');
  };
  window.addEventListener('pagehide', () => { if (sync) sync.stop(); });
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
})();
