// Shared by local playback and the optional, origin-limited player helper.
function partyVideo(video, report, blocked) {
  const abort = new AbortController();
  let buffering = false, pending = false, lastSeek = -Infinity;
  const read = () => ({
    time:video.currentTime, rate:video.playbackRate,
    playing:!video.paused && !video.ended && !buffering
  });
  for (const event of ['loadedmetadata','play','playing','pause','seeked','ratechange','timeupdate','ended','waiting','canplay']) {
    video.addEventListener(event, () => {
      if (event==='waiting') buffering=true;
      if (['playing','pause','canplay','ended'].includes(event)) buffering=false;
      if (video.readyState || event==='waiting') report(read(), event);
    }, {signal:abort.signal});
  }
  return {
    read,
    apply({time, playing, rate}, force = false) {
      if (!playing) video.pause();
      if (!video.readyState) return;
      const target = Math.min(time,video.duration || time);
      const error = target - video.currentTime;
      const distance = Math.abs(error);
      const now = performance.now();
      let speed = rate;
      if (distance > (force || !playing ? .08 : .55)) {
        // Give a buffering decoder time to finish its seek before asking again.
        if (force || (!video.seeking && now-lastSeek>850)) {
          lastSeek=now;
          video.currentTime=target;
        }
      } else if (playing && distance>.08 && !buffering) {
        speed = Math.max(.25,Math.min(4,rate + Math.sign(error)*.04));
      }
      if (Math.abs(video.playbackRate-speed)>.001) video.playbackRate=speed;
      if (playing && video.paused && !pending && target<video.duration) {
        pending=true;
        video.play().catch(err=>{
          if (!abort.signal.aborted && err.name!=='AbortError') blocked();
        }).finally(()=>{ pending=false; });
      }
    },
    stop() { abort.abort(); video.pause(); }
  };
}
