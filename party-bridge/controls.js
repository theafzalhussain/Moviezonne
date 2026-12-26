// Only handle a direct MovieZone embed. No page scripts, network access,
// player URLs, room credentials or messages are passed through this channel.
(() => {
  if (parent === window || parent !== top) return;
  let video, player, site;
  const send = (state, event) => parent.postMessage({type:'mz-party:sample',state,event},site);
  window.addEventListener('message', e => {
    if (e.source !== parent || !['https://moviezone.dev','https://www.moviezone.dev','http://localhost:3001'].includes(e.origin)) return;
    if (e.data?.type !== 'mz-party:read' && e.data?.type !== 'mz-party:apply') return;
    site=e.origin;
    if (!video?.isConnected) {
      player?.stop();
      player=null;
      const candidates = [...document.querySelectorAll('video')].filter(v=>v.readyState && v.getClientRects().length);
      if (candidates.length !== 1) {
        parent.postMessage({type:'mz-party:loading',hasVideo:!!document.querySelector('video')},site);
        return;
      }
      video=candidates[0];
      player=partyVideo(video,send,()=>send(null,'blocked'));
      if (e.data.type==='mz-party:read') return send(player.read(),'ready');
    }
    if (e.data.type==='mz-party:read') return send(player.read(),'sample');
    const state=e.data.state;
    if (!Number.isFinite(state?.time) || state.time<0 || state.time>604800 ||
        typeof state.playing!=='boolean' || !Number.isFinite(state.rate) || state.rate<.25 || state.rate>4) return;
    player.apply(state,e.data.force===true);
  });
})();
