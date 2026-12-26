(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const launch = /^#(movie|tv)\/([1-9]\d{0,9})(?:\/([1-9]\d{0,3})\/([1-9]\d{0,4}))?$/.exec(location.hash);
  let media = launch && (launch[1]==='tv')===!!launch[3] ?
    {type:launch[1], id:+launch[2], season:+launch[3], episode:+launch[4]} : null;
  const preset=!!media;
  let creating = preset || !location.hash.startsWith('#join='), room, storage, key, url, host, attempts=0;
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
    $('pickerFields').hidden=preset;
    $('hostMode').setAttribute('aria-pressed',String(creating));
    $('joinMode').setAttribute('aria-pressed',String(!creating));
    $('partySeason').disabled=$('partyEpisode').disabled=!creating || $('episodeFields').hidden;
    $('headline').textContent=creating?'Host a watch party':'Join a watch party';
    $('intro').textContent=creating?(preset?'Set the mood and invite your friends. You control playback.':
      'Choose a movie or episode, then invite your friends. You control playback.'):
      'Enter your room code or paste an invite link to watch together.';
    $('start').textContent=creating?'Create room':'Join room';
    $('start').disabled=false;
    $('error').hidden=true;
  }
  $('hostMode').onclick=()=>{ creating=true; lobby(); };
  $('joinMode').onclick=()=>{ creating=false; lobby(); };
  let searchTimer, request;
  const searchCache=new Map();
  const yearOf=item=>(item.release_date || item.first_air_date || '').slice(0,4);
  // TMDB image paths are short file names. Anything else is ignored.
  const tmdbImage=(path,size)=>typeof path==='string' && /^\/[\w-]+\.(?:jpe?g|png|webp)$/.test(path)
    ? 'https://image.tmdb.org/t/p/'+size+path : '';
  function showPicked({title,poster,meta}) {
    $('picked').hidden=false;
    $('pickedTitle').textContent=title;
    $('pickedMeta').textContent=meta;
    const src=tmdbImage(poster,'w154'), img=$('pickedPoster');
    img.hidden=!src;
    if (src) img.src=src;
    $('pickedChange').hidden=preset;
    if (!$('roomName').value) $('roomName').placeholder=(title.length>28?title.slice(0,27)+'…':title)+' night';
  }
  function selectTitle(item,title) {
    media={type:item.media_type,id:item.id};
    $('titleSearch').value=title;
    $('matches').replaceChildren();
    const series=media.type==='tv';
    $('episodeFields').hidden=!series;
    $('partySeason').disabled=$('partyEpisode').disabled=!series;
    $('partySeason').value=$('partyEpisode').value=1;
    $('searchNote').textContent=series?'Choose a season and episode':'';
    $('searchWrap').hidden=true;
    showPicked({title,poster:item.poster_path,meta:[series?'Series':'Movie',yearOf(item),
      item.vote_average>0?'★ '+item.vote_average.toFixed(1):''].filter(Boolean).join(' · ')});
    $('error').hidden=true;
    $(series?'partySeason':'roomName').focus();
  }
  $('pickedChange').onclick=()=>{
    media=null;
    $('picked').hidden=true;
    $('searchWrap').hidden=false;
    $('episodeFields').hidden=true;
    $('partySeason').disabled=$('partyEpisode').disabled=true;
    $('searchNote').textContent='';
    $('roomName').placeholder='Movie night';
    $('titleSearch').focus();
    $('titleSearch').select();
  };
  function renderMatches(items) {
    $('searchNote').textContent=items.length?'Select a title below':'No matches. Try another title.';
    $('matches').replaceChildren(...items.map(item=>{
      const title=item.title || item.name;
      const button=document.createElement('button');
      button.type='button';
      button.setAttribute('role','option');
      const src=tmdbImage(item.poster_path,'w92');
      const poster=document.createElement(src?'img':'i');
      if (src) {
        poster.src=src;
        poster.alt='';
        poster.loading='lazy';
        poster.decoding='async';
      } else poster.className='ph';
      const label=document.createElement('span'), detail=document.createElement('small');
      label.textContent=title;
      detail.textContent=[item.media_type==='movie'?'Movie':'Series',yearOf(item),
        item.vote_average>0?'★ '+item.vote_average.toFixed(1):'',item.original_language?.toUpperCase()].filter(Boolean).join(' · ');
      label.append(detail);
      button.append(poster,label);
      button.onclick=()=>selectTitle(item,title);
      return button;
    }));
  }
  async function findTitles(query,signal) {
    const note=$('searchNote');
    try {
      const params=new URLSearchParams({query,language:'en-US',include_adult:'false'});
      const response=await fetch('/api/tmdb/search/multi?'+params,{signal});
      if (!response.ok) throw new Error();
      const data=await response.json();
      if (signal.aborted) return;
      const items=data.results.filter(item=>['movie','tv'].includes(item.media_type) &&
        !item.adult && Number.isSafeInteger(item.id) && item.id>0 && (item.title || item.name)).slice(0,8);
      if (searchCache.size>30) searchCache.delete(searchCache.keys().next().value);
      searchCache.set(query.toLowerCase(),items);
      renderMatches(items);
    } catch {
      if (!signal.aborted) note.textContent='Search unavailable. Edit the title to try again.';
    }
  }
  $('titleSearch').oninput=()=>{
    clearTimeout(searchTimer);
    request?.abort();
    media=null;
    $('matches').replaceChildren();
    $('error').hidden=true;
    $('episodeFields').hidden=true;
    $('partySeason').disabled=$('partyEpisode').disabled=true;
    const query=$('titleSearch').value.trim();
    $('searchNote').textContent=query?'Searching…':'';
    if (!query) return;
    const cached=searchCache.get(query.toLowerCase());
    if (cached) return renderMatches(cached);
    request=new AbortController();
    searchTimer=setTimeout(()=>findTitles(query,request.signal),250);
  };
  $('titleSearch').onkeydown=e=>{
    if (e.key==='ArrowDown' || (e.key==='Enter' && !media && !e.isComposing)) {
      e.preventDefault();
      $('matches').firstElementChild?.focus();
    }
  };
  $('matches').onkeydown=e=>{
    if (e.key!=='ArrowDown' && e.key!=='ArrowUp') return;
    e.preventDefault();
    const next=e.key==='ArrowDown' ? document.activeElement.nextElementSibling : document.activeElement.previousElementSibling;
    (next || (e.key==='ArrowUp' ? $('titleSearch') : null))?.focus();
  };
  $('setup').onchange=()=>{ if (creating) document.body.dataset.theme=$('setup').elements.theme.value; };
  lobby();
  if (preset) {
    const suffix=media.type==='tv' ? 'S'+media.season+' · E'+media.episode : '';
    fetch('/api/tmdb/'+media.type+'/'+media.id+'?language=en-US').then(r=>r.ok?r.json():null).then(data=>{
      if (!data || !(data.title || data.name)) return;
      showPicked({title:data.title || data.name,poster:data.poster_path,
        meta:[media.type==='tv'?'Series':'Movie',yearOf(data),suffix].filter(Boolean).join(' · ')});
    }).catch(()=>{});
  }
  let sync, adapter, videoURL, current, previous, lastSent = 0, lastCorrection = 0, hostOnline = true, dropped = false;
  let restoreUntil=0, restoreHost = false, waiting = false, blocked = false, displayed = false;
  const status = text => { if ($('status').textContent!==text) $('status').textContent = text; };
  function syncPill(kind, text) {
    const pill=$('syncPill');
    if (pill.dataset.kind!==kind) pill.dataset.kind=kind;
    if (pill.textContent!==text) pill.textContent=text;
  }
  const promptPlay = () => {
    blocked = true;
    syncPill('busy','Tap play');
    status('Press play inside the player to enable playback.');
  };
  let toastTimer;
  function notice(text) {
    $('notice').textContent=text;
    $('notice').hidden=false;
    clearTimeout(toastTimer);
    toastTimer=setTimeout(()=>$('notice').hidden=true,3000);
  }
  const typists=new Map();
  let typingAt=0, typingTimer;
  function showTyping() {
    const names=Array.from(typists.values(),p=>p.name);
    const text=names.length>2 ? names[0]+' and '+(names.length-1)+' others are typing'
      : names.length===2 ? names.join(' and ')+' are typing'
      : names.length ? names[0]+' is typing' : '';
    if ($('typingText').textContent!==text) $('typingText').textContent=text;
    $('typing').classList.toggle('active',!!text);
  }
  function clearTypist(id) {
    clearTimeout(typists.get(id)?.timer);
    if (typists.delete(id)) showTyping();
  }
  function typing(msg) {
    if (!msg.value) return clearTypist(msg.id);
    clearTimeout(typists.get(msg.id)?.timer);
    typists.set(msg.id,{name:msg.name,timer:setTimeout(()=>clearTypist(msg.id),3200)});
    showTyping();
  }
  function stopTyping() {
    clearTimeout(typingTimer);
    if (typingAt) sync.send({op:'typing',value:false});
    typingAt=0;
  }
  function clearTyping() {
    stopTyping();
    for (const id of typists.keys()) clearTypist(id);
  }
  $('message').oninput=()=>{
    if (!sync?.ready || !$('message').value.trim()) return stopTyping();
    if (Date.now()-typingAt>1100) {
      sync.send({op:'typing',value:true});
      typingAt=Date.now();
    }
    clearTimeout(typingTimer);
    typingTimer=setTimeout(stopTyping,2000);
  };
  $('message').onblur=stopTyping;
  // ── People, avatars and room events ──
  const known=new Map();
  let seeded=false, lastSettings=null, lastOnline=true, myName='';
  const hue=id=>(id*47+28)%360;
  function avatar(person) {
    const av=document.createElement('span');
    av.className='av';
    av.style.setProperty('--h',hue(person.id));
    av.textContent=[...(person.name || '?').trim()][0] || '?';
    return av;
  }
  function presence(msg) {
    const settings=msg.settings;
    if (!settings.chat) clearTyping();
    for (const id of typists.keys()) {
      if (!msg.members.some(member=>member.id===id)) clearTypist(id);
    }
    // Arrivals and departures appear in the chat once the first roster is known.
    const ids=new Set(msg.members.map(p=>p.id));
    if (seeded) {
      for (const p of msg.members) if (!known.has(p.id) && p.id!==sync.id) system([bold(p.name),' joined the party'],'👋');
      for (const [id,name] of known) if (!ids.has(id)) system([bold(name),' left'],'');
      if (lastSettings) {
        if (lastSettings.locked!==settings.locked) system(settings.locked?'Host locked the room':'Host unlocked the room',settings.locked?'🔒':'🔓');
        if (lastSettings.chat!==settings.chat) system(settings.chat?'Host turned chat on':'Host turned chat off','💬');
      }
      if (lastOnline!==msg.online && !host) system(msg.online?'Host is back':'Host disconnected. Playback paused.',msg.online?'✅':'⚠️');
    }
    seeded=true;
    lastSettings={...settings};
    lastOnline=msg.online;
    known.clear();
    for (const p of msg.members) known.set(p.id,p.name);
    myName=msg.members.find(p=>p.id===sync.id)?.name || myName;

    document.body.dataset.theme=settings.theme;
    $('roomTitle').textContent=settings.title;
    $('privacy').textContent=settings.locked?'🔒 Locked':'Invite only';
    $('locked').checked=settings.locked;
    $('allowChat').checked=settings.chat;
    $('style').value=settings.theme;
    $('message').placeholder=settings.chat?'Message the room…':'Chat turned off by host';
    $('message').disabled=$('send').disabled=$('emojiBtn').disabled=!settings.chat;
    if (!settings.chat) emojiPanel(false);

    const people=[...msg.members].sort((a,b)=>b.host-a.host || (a.id===sync.id ? -1 : b.id===sync.id ? 1 : a.id-b.id));
    $('members').replaceChildren(...people.map(person=>{
      const row=document.createElement('div'), who=document.createElement('div');
      const name=document.createElement('strong'), role=document.createElement('small'), state=document.createElement('span');
      row.className='person';
      row.classList.toggle('ready',person.ready);
      who.className='who';
      name.textContent=person.name+(person.id===sync.id?' (you)':'');
      role.textContent=person.host?'★ Host':'Guest';
      state.className='state';
      state.textContent=person.ready?'Ready':'Not ready';
      who.append(name,role);
      row.append(avatar(person),who,state);
      if (host && !person.host) {
        const remove=document.createElement('button');
        remove.type='button';
        remove.textContent='×';
        remove.title='Remove '+person.name;
        remove.setAttribute('aria-label',remove.title);
        remove.onclick=async()=>{
          if (await ask('Remove '+person.name+' from this room? Lock the room first to keep them out.','Remove')) {
            sync.send({op:'remove',id:person.id});
          }
        };
        row.append(remove);
      }
      if (person.id===sync.id) {
        $('ready').setAttribute('aria-pressed',String(person.ready));
        $('ready').textContent=person.ready?'Ready ✓':"I'm ready";
      }
      return row;
    }));
    const shown=people.slice(0,4).map(avatar);
    if (people.length>4) {
      const more=document.createElement('span');
      more.className='av more';
      more.textContent='+'+(people.length-4);
      shown.push(more);
    }
    $('avatars').replaceChildren(...shown);
    const readyNow=msg.members.filter(p=>p.ready).length;
    $('readyCount').textContent=readyNow+' of '+msg.count+' ready';
    $('readyMeter').style.width=(msg.count ? readyNow/msg.count*100 : 0)+'%';
    $('peopleCount').textContent=' '+msg.count;
    $('people').textContent=msg.count+' / '+settings.capacity+' seats filled';
  }

  // ── Chat ──
  const MAX_ITEMS=150;
  let lastGroup=null, unread=0, baseTitle=document.title;
  const bold=text=>{ const b=document.createElement('b'); b.textContent=text; return b; };
  const clock=ms=>new Date(ms).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
  const nearEnd=()=>{ const l=$('messages'); return l.scrollHeight-l.scrollTop-l.clientHeight<60; };
  const chatVisible=()=>!$('chatPanel').hidden && document.visibilityState==='visible';
  function toEnd() {
    const list=$('messages');
    list.scrollTop=list.scrollHeight;
    $('jump').hidden=true;
  }
  function setUnread(n) {
    unread=n;
    $('unread').hidden=!n || !$('chatPanel').hidden;
    $('unread').textContent=n>99?'99+':n;
    document.title=n && document.visibilityState==='hidden' ? '('+(n>99?'99+':n)+') '+baseTitle : baseTitle;
  }
  function place(node, mine) {
    const list=$('messages'), stick=nearEnd();
    list.append(node);
    while (list.childElementCount>MAX_ITEMS) list.firstElementChild.remove();
    if (stick || mine) toEnd();
    else $('jump').hidden=false;
    if (!mine && (!chatVisible() || !stick)) setUnread(unread+1);
  }
  function system(parts, icon, quiet) {
    const row=document.createElement('div'), pill=document.createElement('span');
    row.className='sys';
    if (icon) {
      const e=document.createElement('span');
      e.className='e';
      e.textContent=icon;
      pill.append(e);
    }
    pill.append(...[].concat(parts));
    row.append(pill);
    lastGroup=null;
    place(row,!!quiet);
  }
  // Emphasise @mentions of the reader without ever parsing HTML.
  function highlight(text) {
    const me=myName.trim();
    if (!me) return [document.createTextNode(text)];
    const tag='@'+me.toLowerCase(), out=[];
    let rest=text, mention=false;
    for (let i=rest.toLowerCase().indexOf(tag); i>=0; i=rest.toLowerCase().indexOf(tag)) {
      mention=true;
      if (i) out.push(document.createTextNode(rest.slice(0,i)));
      const mark=document.createElement('mark');
      mark.textContent=rest.slice(i,i+tag.length);
      out.push(mark);
      rest=rest.slice(i+tag.length);
    }
    if (rest) out.push(document.createTextNode(rest));
    out.mention=mention;
    return out;
  }
  const onlyEmoji=text=>/^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f|\s){1,12}$/u.test(text) && /\p{Extended_Pictographic}/u.test(text);
  function addMessage(msg) {
    const at=(msg.now || Date.now()) - (sync.offset || 0);
    const mine=msg.id===sync.id;
    if (msg.op==='reaction') {
      float(msg.text,mine?'You':msg.name);
      system([bold(mine?'You':msg.name),' reacted'],msg.text,mine);
      return;
    }
    const parts=highlight(msg.text);
    const bubble=document.createElement('p');
    bubble.className='bubble';
    bubble.classList.toggle('jumbo',onlyEmoji(msg.text));
    bubble.append(...parts);
    // Consecutive messages from one person within two minutes share a header.
    if (lastGroup && lastGroup.id===msg.id && at-lastGroup.at<120000 && lastGroup.node===$('messages').lastElementChild) {
      const stick=nearEnd();
      lastGroup.body.append(bubble);
      // A single busy sender must not grow one chat group indefinitely.
      if (lastGroup.body.childElementCount>MAX_ITEMS+1) lastGroup.body.children[1].remove();
      lastGroup.at=at;
      if (parts.mention && !mine) lastGroup.node.classList.add('mention');
      if (stick || mine) toEnd(); else $('jump').hidden=false;
      if (!mine && (!chatVisible() || !stick)) setUnread(unread+1);
      return;
    }
    const row=document.createElement('div'), body=document.createElement('div'), meta=document.createElement('div');
    row.className='msg';
    row.classList.toggle('mine',mine);
    row.classList.toggle('mention',!!parts.mention && !mine);
    body.className='body';
    meta.className='meta';
    meta.append(bold(mine?'You':msg.name));
    if (msg.host) {
      const badge=document.createElement('em');
      badge.textContent='HOST';
      meta.append(badge);
    }
    const time=document.createElement('time');
    time.dateTime=new Date(at).toISOString();
    time.textContent=clock(at);
    meta.append(time);
    body.append(meta,bubble);
    row.append(avatar(msg),body);
    lastGroup={id:msg.id,at,body,node:row};
    place(row,mine);
  }
  // Reactions rise over the video for everybody in the room.
  function float(emoji, who) {
    const layer=$('floaters');
    if (!layer || layer.childElementCount>30 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const item=document.createElement('span'), tag=document.createElement('b');
    item.textContent=emoji;
    tag.textContent=who;
    item.append(tag);
    item.style.left=(62+Math.random()*30)+'%';
    layer.append(item);
    const drift=(Math.random()-.5)*80, rise=layer.clientHeight*(.55+Math.random()*.25);
    const anim=item.animate([
      {transform:'translate(0,20px) scale(.4)',opacity:0},
      {transform:'translate('+drift*.3+'px,-'+rise*.15+'px) scale(1.15)',opacity:1,offset:.12},
      {transform:'translate('+drift*.7+'px,-'+rise*.6+'px) scale(1)',opacity:1,offset:.7},
      {transform:'translate('+drift+'px,-'+rise+'px) scale(.9)',opacity:0}
    ],{duration:2600+Math.random()*700,easing:'cubic-bezier(.2,.6,.4,1)'});
    anim.onfinish=anim.oncancel=()=>item.remove();
  }
  $('messages').addEventListener('scroll',()=>{
    if (nearEnd()) {
      $('jump').hidden=true;
      if (chatVisible()) setUnread(0);
    }
  },{passive:true});
  $('jump').onclick=()=>{ toEnd(); setUnread(0); };
  document.addEventListener('visibilitychange',()=>{
    if (document.visibilityState==='visible' && !$('chatPanel').hidden && nearEnd()) setUnread(0);
    else setUnread(unread);
  });

  let resumeAfterSwitch=false, restoring=null;
  function updatePlayback(force = false) {
    if (!adapter?.apply || !sync.ready || !sync.state || sync.state.source!==roomSource) return;
    if (!host && sync.state.controlled===false) {
      // Hold guests at the room position until the new host player is ready.
      adapter.apply({time:sync.state.time,playing:false,rate:sync.state.rate},force);
      return;
    }
    const target = {...sync.state, time:sync.target()};
    if (blocked && target.playing) return;
    lastCorrection = performance.now();
    adapter.apply(target, force);
  }

  function report(state, event) {
    if (!sync.ready || sync.state.source!==roomSource || !Number.isFinite(state.time) ||
        state.time<0 || state.time>604800 || !Number.isFinite(state.rate) ||
        state.rate<.25 || state.rate>4 || typeof state.playing!=='boolean') return;
    const now = performance.now();
    if (state.playing) blocked=false;
    if (!playerReady) {
      playerReady=true;
      unavailable.delete(activeSource);
      renderSources();
    }
    if (!host) {
      const target = sync.state;
      if (target.controlled===false) {
        if (state.playing || event==='ready') updatePlayback();
        return;
      }
      const off = Math.abs(sync.target()-state.time);
      const recovered = event==='loadedmetadata' || event==='ready' ||
        (waiting && (event==='playing' || event==='canplay' || state.playing));
      if (event==='waiting') waiting=true;
      if (recovered) waiting=false;
      const mismatch = state.playing!==target.playing || Math.abs(target.rate-state.rate)>.05 ||
        off > (target.playing ? .12 : .08);
      if (recovered || (now-lastCorrection>400 && (mismatch || state.rate!==target.rate))) {
        updatePlayback(recovered);
      }
      if (hostOnline) syncPill(mismatch || blocked ? 'busy' : 'ok', blocked ? 'Tap play' : mismatch ? 'Syncing…' : 'In sync');
      if (!mismatch && hostOnline && !blocked) status(target.playing ? 'Playing with host' : 'Paused by host');
      return;
    }
    if (restoreHost) {
      restoreHost=false;
      previous=null;
      restoring={...sync.state,time:sync.target(),playing:resumeAfterSwitch || sync.state.playing};
      resumeAfterSwitch=false;
      restoreUntil=now+2200;
      adapter.apply(restoring,true);
      syncPill('busy','Restoring');
      status('Restoring room playback…');
      return;
    }
    if (restoring) {
      // Ignore early samples from a new frame until the requested seek lands.
      if (now<restoreUntil && (Math.abs(restoring.time-state.time)>.35 ||
          (restoring.playing!==state.playing && !blocked))) return;
      restoring=null;
    }
    waiting = event==='waiting' || (waiting && !state.playing && event!=='pause' && event!=='ended');
    const before=previous;
    const predicted=before && before.time+(before.playing ? (now-before.at)/1000*before.rate : 0);
    let op='sync';
    if (!before || before.playing!==state.playing) op=state.playing?'play':'pause';
    else if (event==='seeked' || Math.abs(predicted-state.time)>(state.playing ? .35 : .05)) op='seek';
    else if (state.rate===before.rate && (!state.playing || now-lastSent<1800)) return;
    previous={...state,at:now};
    lastSent=now;
    sync.update(op,state);
    if (blocked) return promptPlay();
    syncPill('host','You control playback');
    status(waiting ? 'Buffering' : state.playing ? 'Playing for everyone' : 'Paused for everyone');
  }

  // Only players with built-in room support. Pro publishes host events only.
  const sources = [
    ['omni','OmniPlay 4K'], ['pro','Pro Stream'], ['local','Local Video']
  ];
  let roomSource='omni', activeSource, pendingFile;
  const sourceName = id => sources.find(([key])=>key===id)?.[1];

  const roomPlayerKey = () => !host && roomSource==='pro' ? 'omni' : roomSource;

  function playerURL(key,m) {
    const path=m.type+'/'+m.id+(m.type==='tv'?'/'+m.season+'/'+m.episode:'');
    switch (key) {
      case 'omni': return 'https://embed.vidrift.net/embed/'+path+'?autoplay=0&brandColor=ffc107';
      case 'pro': return 'https://vidlink.pro/'+path+'?lang=hi';
    }
  }

  function playerFrame(key,m) {
    const frame = document.createElement('iframe');
    frame.title = 'MovieZone · '+sourceName(key);
    frame.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
    frame.allowFullscreen = true;
    frame.referrerPolicy = key==='omni'?'origin':'no-referrer';
    frame.src = playerURL(key,m);
    return frame;
  }

  // https://vidlink.pro/ documents PLAYER_EVENT in the player-to-parent
  // direction. Keep guests on a controllable player, even on late join.
  function proHostPlayer(m) {
    const frame=playerFrame('pro',m);
    const url=new URL(frame.src);
    const start=Math.floor(sync.target());
    if (start>0) url.searchParams.set('startAt',start);
    url.searchParams.set('autoplay',String(resumeAfterSwitch || sync.state.playing));
    frame.src=url.href;
    resumeAfterSwitch=restoreHost=false;
    let playing=false, held=false, lastTime, warned=false, lastMove=performance.now();
    function receive(e) {
      if (e.source!==frame.contentWindow || e.origin!==url.origin || !sync.ready ||
          e.data?.type!=='PLAYER_EVENT') return;
      const d=e.data.data;
      if (!d || !['play','pause','seeked','ended','timeupdate'].includes(d.event)) return;
      const id=d.mtmdbId ?? d.tmdbId;
      if ((id!=null && Number(id)!==m.id) || (d.mediaType && d.mediaType!==m.type) ||
          (m.type==='tv' && ((d.season!=null && Number(d.season)!==m.season) ||
          (d.episode!=null && Number(d.episode)!==m.episode)))) {
        sync.update('pause',{time:lastTime ?? sync.target(),playing:false});
        resetPlayer();
        syncPill('off','Title changed');
        status('Start a new room for another title or episode.');
        return;
      }
      const time=d.currentTime;
      if (!Number.isFinite(time) || time<0 || time>604800) return;
      if (d.event==='play') playing=true;
      if (d.event==='pause' || d.event==='ended') playing=false;
      if (time===lastTime && d.event==='timeupdate') return;
      lastMove=performance.now();
      held=false;
      lastTime=time;
      report({time,playing:playing && !held,rate:1},d.event);
    }
    window.addEventListener('message',receive);
    $('screen').replaceChildren(frame);
    // A buffering host can stop sending time updates without sending pause.
    const timer=setInterval(()=>{
      if (!sync.ready) return;
      if (!warned && lastTime===undefined && performance.now()-lastMove>15000) {
        warned=true;
        syncPill('busy','Waiting for playback');
        status('No Pro Stream events yet. Press play or choose OmniPlay if playback has already started.');
      }
      if (held || !playing || performance.now()-lastMove<3500) return;
      held=true;
      report({time:lastTime,playing:false,rate:1},'waiting');
    },750);
    return {
      stop() {
        clearInterval(timer);
        window.removeEventListener('message',receive);
        frame.remove();
      }
    };
  }

  function omniPlayer(m) {
    const origin = 'https://embed.vidrift.net';
    const frame = playerFrame('omni',m);
    let observed, sampled, requested=0, movingAt, frozen=false;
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
        else status('Waiting for the player to accept controls…');
        return;
      }
      if (kind === 'wont-play' || kind === 'unreleased' || kind === 'episode' ||
          (d.tmdbId && +d.tmdbId !== m.id) ||
          (m.type === 'tv' && ((d.season && +d.season !== m.season) || (d.episode && +d.episode !== m.episode)))) {
        if (host) sync.update('pause',{time:observed?.time || 0, playing:false});
        resetPlayer();
        unavailable.add('omni');
        renderSources();
        syncPill('off','Unavailable');
        status(kind === 'episode' ? 'Start a new room for another episode.' : 'Player unavailable. See playback options below.');
        return;
      }
      if (!['state','paused','unpaused','progress','ended'].includes(kind)) return;
      if (kind === 'state' && typeof d.paused !== 'boolean') return;
      const now=performance.now();
      const time=d.currentTime ?? (observed && observed.time+
        (observed.playing && !frozen ? (now-sampled)*observed.rate/1000 : 0));
      if (!Number.isFinite(time)) return;
      const ready=!observed;
      const playing=kind==='state' ? !d.paused : kind==='unpaused' || (kind==='progress' && (observed?.playing ?? true));
      if (!playing || !observed?.playing || time!==observed.time) movingAt=now;
      frozen = playing && now-movingAt>1200;
      observed={time,rate:Number(d.speed) || observed?.rate || 1,playing};
      sampled=now;
      report(frozen ? {...observed,playing:false} : observed, ready ? 'ready' : frozen ? 'waiting' : kind);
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
      if (sync.ready) send('get-state');
      if (!sync.ready || document.hidden) return;
      if ((!observed && ++requested===12) || (observed && performance.now()-sampled>12000 && playerReady)) {
        playerReady=false;
        unavailable.add('omni');
        if (host && previous?.playing) {
          sync.update('pause',{...previous,playing:false});
          previous=null;
        }
        renderSources();
        syncPill('off','No response');
        status('OmniPlay is not responding. Try another server or a matching local file.');
      }
    }, 1000);
    return {
      apply(state, force) {
        // Project the last sample to this instant before comparing clocks.
        const elapsed=observed?.playing && !frozen ? (performance.now()-sampled)*observed.rate/1000 : 0;
        const tolerance=force || !state.playing ? .08 : .12;
        if (!observed || Math.abs(observed.time+elapsed-state.time)>tolerance) send('resume',{currentTime:state.time});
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

  let playerReady=false;
  const unavailable=new Set();
  function resetPlayer() {
    adapter?.stop();
    adapter = previous = null;
    restoreUntil=0;
    waiting = blocked = playerReady = false;
    restoring=null;
    $('screen').replaceChildren();
    if (videoURL) URL.revokeObjectURL(videoURL);
    videoURL = null;
    activeSource=null;
    renderSources();
  }

  function renderSources() {
    const other = activeSource && activeSource!==roomPlayerKey();
    $('follow').hidden=host || !other;
    $('follow').textContent=roomSource==='pro'?'Follow on OmniPlay':'Use host source';
    for (const button of $('sources').children) {
      const id=button.dataset.source, selected=activeSource===id;
      button.hidden=id==='pro' && !host;
      const mode=selected && playerReady ? 'ready' : unavailable.has(id) ? 'missing'
        : id==='local' && !adapter && selected ? 'choose' : selected ? 'checking'
        : id==='local' ? 'choose' : id==='pro' ? 'host' : 'native';
      button.dataset.sync=mode;
      button.setAttribute('aria-pressed',String(selected));
      button.querySelector('small').textContent={
        ready:id==='pro'?'Host syncing':'Auto sync', missing:'No response', checking:'Checking sync…',
        native:'Built-in sync', host:'Guests on OmniPlay', choose:'Choose file'
      }[mode];
    }
    const chooseFile=activeSource==='local' && !adapter;
    const pending=activeSource && !playerReady && !unavailable.has(activeSource);
    if (chooseFile) {
      syncPill('busy','Choose file');
      status('Select the same video on this device to sync.');
    } else if (pending) {
      syncPill('busy','Connecting');
      status('Checking playback controls…');
    } else if (!host && sync.state?.controlled===false) {
      syncPill('busy','Waiting for host');
      status('Waiting for host player controls…');
    }
    if (roomSource==='pro') {
      $('sourceNote').textContent=host
        ? 'Pro Stream sends play, pause and seek to guests on OmniPlay. Use normal speed and matching editions.'
        : 'Host · Pro Stream. You · '+(sourceName(activeSource) || 'Local video')+'. Use the same edition for accurate sync.';
      if (host && pending) status('Press play in Pro Stream to start the room.');
      return;
    }
    $('sourceNote').textContent=activeSource==='local'
      ? 'Choose the same edition on each device. Video files stay on your device.'
      : host ? 'Your playback controls set the room timeline.'
      : 'Host source · '+sourceName(roomSource)+'. Your own selection applies only to this device.';
  }

  function usePlayer(key=roomPlayerKey(),file) {
    if (!sourceName(key) || (key==='pro' && !host)) return;
    resetPlayer();
    unavailable.delete(key);
    activeSource=key;
    if (key==='omni') {
      adapter=omniPlayer(current);
    } else if (key==='pro') {
      adapter=proHostPlayer(current);
    } else if (!file) {
      const choose=document.createElement('button');
      choose.type='button';
      choose.textContent='Choose matching video';
      choose.onclick=()=>$('picker').click();
      $('screen').append(choose);
    } else {
      const video=document.createElement('video');
      video.controls=video.playsInline=true;
      videoURL=URL.createObjectURL(file);
      adapter=partyVideo(video,report,promptPlay);
      video.onerror=()=>{
        if (video.parentNode!==$('screen')) return;
        if (host && sync.ready) sync.update('pause',{time:sync.target(),playing:false,rate:1});
        usePlayer('local');
        status('Unable to play this file. Choose a supported format.');
      };
      video.src=videoURL;
      $('screen').append(video);
    }
    renderSources();
  }

  function roomPlayer(source) {
    const next=sourceName(source)?source:'omni';
    if (next===roomSource) return;
    const follow=host || !activeSource || activeSource===roomPlayerKey();
    if (host && previous) resumeAfterSwitch=previous.playing;
    roomSource=next;
    const file=pendingFile;
    pendingFile=null;
    if (follow && activeSource!==roomPlayerKey()) {
      restoreHost=host && (sync.state.time>0 || resumeAfterSwitch);
      usePlayer(roomPlayerKey(),file);
    } else {
      renderSources();
      updatePlayback(true);
    }
  }

  for (const [id,name] of sources) {
    const button=document.createElement('button');
    button.type='button';
    button.dataset.source=id;
    const label=document.createElement('small');
    // renderSources sets the capability label when the room opens.
    button.append(name,label);
    button.onclick=()=>{
      if (!sync.ready) return notice('Wait for the room to reconnect.');
      if (id==='local') return $('picker').click();
      pendingFile=null;
      if (host && roomSource!==id) sync.send({op:'source',source:id});
      else if (activeSource!==id || unavailable.has(id)) usePlayer(id);
    };
    $('sources').append(button);
  }
  $('follow').onclick=()=>usePlayer();

  // Poster, backdrop and a short fact line for the room header.
  function hero(data) {
    const poster=tmdbImage(data.poster_path,'w185'), backdrop=tmdbImage(data.backdrop_path,'w1280');
    if (poster) {
      $('poster').src=poster;
      $('poster').hidden=false;
    }
    if (backdrop) $('room').style.setProperty('--backdrop','url("'+backdrop+'")');
    const facts=[];
    const year=yearOf(data);
    if (year) facts.push(year);
    if (current.type==='tv') facts.push('Season '+current.season+' · Episode '+current.episode);
    else if (data.runtime>0) facts.push(Math.floor(data.runtime/60)+'h '+data.runtime%60+'m');
    const genres=(data.genres || []).slice(0,2).map(g=>g.name).filter(Boolean);
    if (genres.length) facts.push(genres.join(', '));
    const meta=$('meta');
    meta.replaceChildren();
    facts.forEach((fact,i)=>{
      if (i) {
        const dot=document.createElement('span');
        dot.className='dot';
        dot.textContent='•';
        meta.append(dot);
      }
      meta.append(fact);
    });
    if (data.vote_average>0) {
      const star=document.createElement('span');
      star.className='star';
      star.textContent=(facts.length?'  ★ ':'★ ')+data.vote_average.toFixed(1);
      meta.append(star);
    }
  }

  function enter(msg) {
    current = msg.media;
    roomSource=sourceName(msg.state.source)?msg.state.source:'omni';
    restoreHost = host && msg.rev > 0;
    $('lobby').hidden = true;
    $('room').hidden = false;
    $('admin').hidden=!host;
    $('roomCode').textContent=pretty(room);
    $('link').value=url;
    const invitation='Join my MovieZone watch party · '+pretty(room)+'\n'+url;
    $('whatsapp').href='https://wa.me/?text='+encodeURIComponent(invitation);
    $('mail').href='mailto:?subject=MovieZone%20Watch%20Party&body='+encodeURIComponent(invitation);
    $('role').textContent = host ? 'Watch party · You’re hosting' : 'Watch party · Guest';
    $('leave').textContent = host ? 'End party' : 'Leave room';
    syncPill(host?'host':'busy',host?'You control playback':'Syncing…');
    const suffix = current.type==='tv' ? ' · S'+current.season+' E'+current.episode : '';
    $('title').textContent = (current.type==='tv'?'Series':'Movie')+' #'+current.id+suffix;
    fetch('/api/tmdb/'+current.type+'/'+current.id+'?language=en-US')
      .then(r => r.ok ? r.json() : null).then(data => {
        if (data?.title || data?.name) {
          $('title').textContent = (data.title || data.name)+suffix;
          document.title=(data.title || data.name)+' · Watch Party · MovieZone';
          baseTitle=document.title;
        }
        if (data) hero(data);
      }).catch(()=>{});
    if (host) {
      try { sessionStorage.setItem(storage, key); } catch {}
    }
    history.replaceState(null,'',url);
    displayed = true;
    usePlayer();
  }

  function finish(text) {
    pendingFile=null;
    clearTyping();
    resetPlayer();
    try { sessionStorage.removeItem(storage); } catch {}
    $('room').hidden = true;
    $('lobby').hidden = false;
    $('start').hidden = true;
    $('setup').hidden=true;
    $('modes').hidden=true;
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
      $('start').disabled=$('hostMode').disabled=$('joinMode').disabled=false;
      $('error').hidden=false;
      $('error').textContent=msg.reason;
      return;
    }
    if (msg.op==='notice') return notice(msg.text);
    if (msg.op==='typing') return typing(msg);
    if (msg.op==='chat') clearTypist(msg.id);
    if (msg.op==='chat' || msg.op==='reaction') return addMessage(msg);
    if (msg.op === 'offline') {
      pendingFile=null;
      clearTyping();
      if (displayed) {
        status('Reconnecting to the room…');
        if (!dropped) system('Connection lost. Reconnecting…','📡');
        dropped=true;
      }
      syncPill('off','Offline');
      $('connection').textContent = 'Reconnecting…';
      $('connection').classList.remove('live');
      previous=null;
      if (activeSource==='pro') {
        // No remote pause API. Unmount on connection loss so the host cannot
        // run ahead of guests while the server holds the last position.
        resetPlayer();
        status('Reconnecting to the room…');
      } else adapter?.apply({time:sync.target(),playing:false,rate:1},false);
      return;
    }
    if (msg.op==='pong' && Number.isFinite(sync.rtt)) {
      const text='Live · '+Math.max(1,Math.round(sync.rtt))+' ms';
      if ($('connection').textContent!==text) $('connection').textContent=text;
    }
    if (msg.op === 'welcome') {
      $('connection').textContent = 'Live';
      $('connection').classList.add('live');
      // Seat numbers change on reconnect, so rebuild the roster silently.
      seeded=false;
      if (dropped) system('Back in the room','✅');
      dropped=false;
      if (!displayed) enter(msg);
      else {
        syncPill(host?'host':'busy',host?'You control playback':'Syncing…');
        roomPlayer(msg.state.source);
        if (host && roomSource==='pro' && !activeSource) usePlayer();
        else updatePlayback(true);
      }
    } else if (msg.op==='source') {
      if (sourceName(msg.state.source)) system([host?'You switched to ':'Host switched to ',bold(sourceName(msg.state.source))],'📺',host);
      roomPlayer(msg.state.source);
    } else if (msg.op === 'people') {
      hostOnline = msg.online;
      presence(msg);
      if (!hostOnline && !host) syncPill('busy','Host away');
      if (!playerReady || sync.state.controlled===false) renderSources();
      else if (!hostOnline) status('Host disconnected. Waiting for them to return…');
      else if (!host && !blocked) status(sync.state.playing ? 'Following host' : 'Paused by host');
    } else if (msg.state && !host) {
      if (msg.state.source!==roomSource) roomPlayer(msg.state.source);
      updatePlayback(['seek','play','pause'].includes(msg.op));
    }
  }

  function connect() {
    if (creating && !media) {
      $('error').hidden=false;
      $('error').textContent='Choose a movie or series from the search results.';
      $('titleSearch').focus();
      return;
    }
    if (creating && !preset && media.type==='tv') {
      media.season=Number($('partySeason').value || 1);
      media.episode=Number($('partyEpisode').value || 1);
    }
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
    const settings={title:$('roomName').value.trim() || $('roomName').placeholder,capacity:+$('capacity').value,theme:$('setup').elements.theme.value};
    $('start').disabled=$('hostMode').disabled=$('joinMode').disabled=true;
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
    if (Date.now()-lastPost < 750) {
      if (op==='chat') notice('Give others a moment to respond.');
      return false;
    }
    lastPost=Date.now();
    sync.send({op,text});
    return true;
  }
  const LIMIT=180;
  function count() {
    const left=LIMIT-[...$('message').value].length;
    $('counter').textContent=left<=40 ? String(left) : '';
    $('counter').classList.toggle('max',left<=0);
  }
  $('message').addEventListener('input',count);
  $('compose').onsubmit=e=>{
    e.preventDefault();
    const text=$('message').value.trim();
    if (text && post('chat',text)) {
      stopTyping();
      $('message').value='';
      count();
      emojiPanel(false);
    }
  };
  for (const text of ['👏','😂','❤️','😮','🔥','🍿']) {
    const button=document.createElement('button');
    button.type='button';
    button.textContent=text;
    button.title='Send '+text;
    button.onclick=()=>post('reaction',text);
    $('reactions').append(button);
  }

  // Emoji palette inserts at the caret. Text emoji are ordinary chat.
  function emojiPanel(open) {
    $('emojiPanel').hidden=!open;
    $('emojiBtn').setAttribute('aria-expanded',String(open));
  }
  for (const e of ['😀','😂','🤣','😍','🥹','😎','🤔','😴','😱','😭','😡','🥳','👍','👎','🙏','👀','💯','🔥','❤️','💔','🎉','🍿','🎬','⭐']) {
    const b=document.createElement('button');
    b.type='button';
    b.textContent=e;
    b.onclick=()=>{
      const input=$('message'), start=input.selectionStart ?? input.value.length, end=input.selectionEnd ?? start;
      if ([...input.value].length+[...e].length>LIMIT) return;
      input.setRangeText(e,start,end,'end');
      input.focus();
      input.dispatchEvent(new Event('input'));
    };
    $('emojiPanel').append(b);
  }
  $('emojiBtn').onclick=()=>emojiPanel($('emojiPanel').hidden);
  document.addEventListener('click',e=>{
    if (!$('emojiPanel').hidden && !e.target.closest('#emojiPanel,#emojiBtn')) emojiPanel(false);
  });

  // Chat and People tabs share the side panel.
  function showTab(name) {
    const chat=name==='chat';
    $('chatTab').setAttribute('aria-selected',String(chat));
    $('peopleTab').setAttribute('aria-selected',String(!chat));
    $('chatTab').tabIndex=chat?0:-1;
    $('peopleTab').tabIndex=chat?-1:0;
    $('chatPanel').hidden=!chat;
    $('peoplePanel').hidden=chat;
    if (chat) {
      if (!unread || nearEnd()) toEnd();
      setUnread(0);
    } else setUnread(unread);
  }
  $('chatTab').onclick=()=>showTab('chat');
  $('peopleTab').onclick=()=>showTab('people');
  $('chatTab').parentElement.onkeydown=e=>{
    if (e.key!=='ArrowRight' && e.key!=='ArrowLeft') return;
    const next=$('chatTab').getAttribute('aria-selected')==='true' ? 'people' : 'chat';
    showTab(next);
    $(next+'Tab').focus();
  };

  // A themed confirmation instead of the browser's blocking dialog.
  function ask(text, action) {
    const dialog=$('ask');
    if (!dialog.showModal) return Promise.resolve(confirm(text));
    $('askText').textContent=text;
    $('askOk').textContent=action;
    dialog.returnValue='';
    dialog.showModal();
    // Resolve from the button press itself. Some browsers delay "close" in background tabs.
    return new Promise(resolve=>{
      const form=dialog.querySelector('form'), stop=new AbortController();
      const done=ok=>{ stop.abort(); resolve(ok); };
      form.addEventListener('submit',e=>done(e.submitter?.value==='ok'),{signal:stop.signal});
      dialog.addEventListener('cancel',()=>done(false),{signal:stop.signal});
      dialog.addEventListener('close',()=>done(dialog.returnValue==='ok'),{signal:stop.signal});
    });
  }

  function theater(on) {
    document.body.classList.toggle('theater',on);
    $('theater').setAttribute('aria-pressed',String(on));
    try { localStorage.setItem('mz-party-theater',on?'1':''); } catch {}
  }
  try { if (localStorage.getItem('mz-party-theater')) theater(true); } catch {}
  $('theater').onclick=()=>theater(!document.body.classList.contains('theater'));

  // Keyboard: "/" focuses chat, "T" toggles theater mode, Esc closes the palette.
  document.addEventListener('keydown',e=>{
    if ($('room').hidden || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key==='Escape') return emojiPanel(false);
    if (e.target.closest('input,select,textarea,[contenteditable]') || $('ask').open) return;
    if (e.key==='/' && !$('message').disabled) {
      e.preventDefault();
      showTab('chat');
      $('message').focus();
    } else if ((e.key==='t' || e.key==='T') && matchMedia('(min-width:961px)').matches) {
      theater(!document.body.classList.contains('theater'));
    }
  });

  $('leave').onclick = async () => {
    if (host && !(await ask('End the party for everyone in this room?','End party'))) return;
    sync.leave();
    finish(host ? 'You ended the party.' : 'You left the room.');
  };
  $('picker').onchange = () => {
    const file=$('picker').files[0];
    $('picker').value='';
    if (!file) return;
    if (!sync.ready) return notice('Wait for the room to reconnect.');
    // Keep the current player until the host picks a file and the room confirms the change.
    if (host && roomSource!=='local') {
      pendingFile=file;
      sync.send({op:'source',source:'local'});
      return;
    }
    if (host) {
      restoreHost=true;
      resumeAfterSwitch=sync.state.playing;
    }
    usePlayer('local',file);
  };
  window.addEventListener('pagehide', () => { if (sync) sync.stop(); });
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
})();
