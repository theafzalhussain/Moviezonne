# MovieZone Watch Party

On the homepage, select the floating **Watch Party** button. On phones it sits in the middle of the bottom navigation. Search for a movie or series, select a result and, for series, enter the season and episode. Set your display name, room title, seat limit and theme, then select **Create room**. A seat includes the host. Tap the code to copy it, use **Copy link**, or choose **Share** to open the device share sheet. Browsers without a share sheet offer WhatsApp and email links.

Friends can open the invitation or select **Watch Party** on the homepage and then **Join room**. The join screen accepts a full invitation URL or a 10-character code. Spaces, case and hyphens are ignored. The host uses the usual player controls. Guests follow automatically. If the browser blocks autoplay, tap play once inside the player.

The side panel has **Chat** and **People** tabs. Chat and emoji reactions are live. Messages from the same person within two minutes are grouped, your own messages sit on the right, and `@YourName` mentions are highlighted. Reactions also float over the video for everyone. The chat shows when people join or leave, when the host changes the server, locks the room or turns chat off, and when your connection drops and recovers. A badge counts unread messages on the Chat tab and in the browser tab title. Press `/` to start typing and `T` for theater mode on desktop. Typing indicators send only an activity flag. They clear after two seconds of inactivity, on send, blur or disconnect, or when the host disables chat. Each browser keeps up to 150 entries on screen for the current visit. The server stores no chat history. Display names are self-chosen. Use the host star to identify the host. Hosts can change themes, disable text chat, lock new joins, and remove viewers from the People tab. Ending the party and removing a viewer both ask for confirmation. Lock the room before removing someone if you want to keep them out.

The room checks playback automatically. **Auto sync** on the selected server means the player has reported its state. The guest badge shows **In sync** only when the time, playback state and speed agree with the room within tolerance. The header shows an estimate of round-trip network latency, separate from playback drift.

**Playback servers** lists OmniPlay 4K, Flicky Stream, 4K Ultra HD, MultiLang HD, Phantom Multi and Hindi Dub 4K. The host sets the default for current viewers and late arrivals. Guests can choose another server on their own device and select **Use host server** to follow again. Only one player loads per device.

**OmniPlay 4K** uses the [VidRift control API](https://vidrift.net/docs/) for built-in sync. Use matching editions and start another room when changing episodes.

### Desktop helper for the other five servers

The repository includes a Chromium extension in [party-bridge](party-bridge). To test it on a desktop, open `chrome://extensions`, enable Developer mode, select **Load unpacked**, choose that folder and reload the party page. Every participant using an alternate embed needs it on their own browser. Deploying the site does not install the extension.

The helper supports one visible HTML video in a direct Flicky Stream, 4K Ultra HD, MultiLang HD, Phantom Multi or Hindi Dub 4K frame on the listed origins. It listens to the direct parent at MovieZone or the local development site. No room keys, chat, media files or player URLs pass through it. The site accepts samples only from the selected frame and origin. A nested cross-origin player or a player without an accessible video may not respond. While the party is in the foreground, a missing helper is normally detected in about five seconds after frame load. The check allows additional time for loading video. If control messages stop arriving, MovieZone shows a notice and switches to OmniPlay. Failure on the host changes the room server, while failure on a guest changes only that device. A fallback is playback from OmniPlay and depends on that provider having the same title. When OmniPlay itself is unavailable, the room keeps chat open and reports the problem.

### Other watch page providers

A new full guest player needs a documented way to read its time and apply play, pause and seek without reloading the iframe. The reviewed [Nexus](https://www.moviesnexus.fun/), [Nitro](https://nxsha.space/embed), [VidFast](https://vidfast.vc/) and [AnimePahe via VidNest](https://vidnest.fun/) integrations did not establish that complete interface. The MovieZone Anime/Toon Hindi wrapper selects other embedded players and cannot control all of them. Its VidRift backup is already available as OmniPlay.

## Run

- Run `npm ci`, `npm start`, and open the site at `http://localhost:3001`. Use separate browser profiles for testing. A localhost link is only usable on the same machine.
- Run `npm run test:party` for real Socket.IO and legacy WebSocket clients against an ephemeral local server. Set `PARTY_TEST_URL` to an isolated local Worker origin to exercise the same tests against that runtime.
- With Python packages `av` and `playwright` and Playwright Chromium installed, run `python scripts/watch-party-browser.py` from the project root. This offline test uses real Socket.IO rooms, the unpacked helper and a generated silent WebM in six simulated provider frames. It verifies host controls, guest correction, network recovery, typing, messages and automatic fallback to OmniPlay. It does not verify third-party availability.
- On a Node host, expose HTTPS and pass WebSocket upgrades, the original Host, Origin, and Sec-WebSocket-Protocol headers through to `/api/party-io/` including its query string, and `/api/watch-party` for older WebSocket clients. Use a single Node process for rooms or route all connections for the same room to one process. Ordinary round-robin PM2 clustering splits rooms.
- On Cloudflare, deploy the Worker with the included `WATCH_PARTY` Durable Object binding and `party-v1` migration in `wrangler.jsonc`. Each room has a dedicated object. The Worker uses the standard WebSocket API with active in-memory sessions. Open connections may incur duration charges. Evaluate connection limits and edge rate limiting before broad rollout.
- A static or Vercel-only deployment needs a WebSocket-capable backend on the same origin for `/api/party-io/`.

## Client integration example

The working client is in [party.js](party.js). This smaller example uses the same [transport and native video adapter](party-sync.js). Serve it on the same origin as the backend and supply a permitted video at the indicated path. The first viewer opens the page without a fragment and shares the generated link. The link never includes the host key.

```html
<video id="film" src="/media/example.mp4" controls playsinline></video>
<button id="connect">Connect</button>
<a id="invite"></a>
<p id="notice" role="status"></p>
<script src="/socket.io.min.js?v=4.8.4"></script>
<script src="/party-sync.js?v=4"></script>
<script src="/party-bridge/media.js?v=1"></script>
<script>
const video = document.getElementById('film');
const notice = document.getElementById('notice');
document.getElementById('connect').onclick = function () {
  this.disabled = true;
  const invited = /^#join=([A-HJ-NP-Z2-9]{10})$/.exec(location.hash);
  const room = invited ? invited[1] : PartySync.code();
  let player;
  const client = new PartySync({
    room,
    key: invited ? undefined : PartySync.random(32),
    media: invited ? undefined : {type:'movie', id:123},
    onEvent(msg, session) {
      if (msg.op === 'closed' || msg.op === 'offline') {
        video.pause();
        notice.textContent = msg.reason || 'Reconnecting…';
        if (msg.op === 'closed') player.stop();
        return;
      }
      if (msg.op === 'welcome' && session.host) {
        const a = document.getElementById('invite');
        a.href = location.origin + location.pathname + '#join=' + room;
        a.textContent = 'Copy this invitation link';
        session.update('sync', {time:video.currentTime, playing:!video.paused, rate:video.playbackRate});
      }
      if (msg.state && !session.host) follow(['welcome','play','pause','seek'].includes(msg.op));
    }
  });
  function follow(force=false) {
    if (client.ready) player.apply({...client.state, time:client.target()}, force);
  }
  player = partyVideo(video, (state, event) => {
    if (!client.host) {
      if (event === 'loadedmetadata' || event === 'canplay') follow();
      return;
    }
    const op = {playing:'play', waiting:'pause', pause:'pause', seeked:'seek', ended:'pause', ratechange:'sync'}[event];
    if (op) client.update(op, state);
  }, () => { notice.textContent = 'Press play to enable playback.'; });
};
</script>
```

## Room behaviour

- The invitation uses a random 10-character code in the URL fragment. Creation retries on an active-code collision. Anyone with the code or link can join an unlocked room up to its seat limit. The first frame establishes the host with a separate 32-byte key stored in the host tab's session storage. Keep WebSocket headers and payloads out of logs.
- The server validates the media identity, playback position and rate, assigns an increasing revision and timestamps each snapshot. It rejects guest playback commands. The browser uses recent low-latency heartbeat samples to estimate server time. Host snapshots include a bounded capture timestamp. During playback the server also sends guests the current timeline every two seconds. Guests correct small errors and seek on larger gaps, including after a stall or reconnect. Background tabs, buffering and browser autoplay policy can delay convergence.
- Up to 12 people including the host. Rooms expire after six hours. The host can end the session immediately. If the host drops, guests pause and the original tab can rejoin for 45 seconds after disconnection is detected. Rooms are temporary and do not survive server restarts or Worker replacement.
- The room client uses Socket.IO 4 over WebSocket. Both runtimes use the Socket.IO server. `party-engine.js` connects the Engine.IO transport to a Cloudflare WebSocket. The browser bundle `socket.io.min.js` comes from the installed `socket.io-client/dist` package, with the MIT license included. Keep the bundle version and the script URL in sync during upgrades.
- `party-node.js` and the Worker share `party-room.js`. The navigation button opens a dedicated room page, so the rest of the website loads no WebSocket code or room connections.
