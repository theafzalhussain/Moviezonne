# MovieZone Watch Party

Open a movie or choose an episode on its watch page. Choose **Watch Party**, set your display name, room title, seat limit and theme, then select **Create room**. A seat includes the host. Tap the code to copy it, use **Copy link**, or choose **Share** to open the device share sheet. Browsers without a share sheet offer WhatsApp and email links.

Friends can open the invitation or use **Join Watch Party** in the footer. The join screen accepts a full invitation URL or a 10-character code. Spaces, case and hyphens are ignored. The host uses the usual player controls. Guests can use **Sync now** or tap play if the browser requires a gesture.

The participant list shows who is ready. Chat and emoji reactions are live. Each browser keeps up to 80 entries on screen for the current visit. The server stores no chat history. Display names are self-chosen. Use the host star to identify the host. Hosts can change themes, disable text chat, lock new joins, and remove viewers. Lock the room before removing someone if you want to keep them out.

Under the player, **Playback servers** lists the watch page’s first six choices. A host change switches the room default for current viewers and late arrivals. A guest can override it on their own device and choose **Use host server** to follow again. Only one player is loaded per device.

**OmniPlay 4K** uses the [VidRift control API](https://vidrift.net/docs/) for automatic playback sync. **Flicky Stream**, **4K Ultra HD**, **MultiLang HD**, **Phantom Multi** and **Hindi Dub 4K** use manual controls. The server selection is shared, but guests start, pause and seek on their own players. When the host returns to OmniPlay, the room restores the last synced position, which can differ from progress made in a manual player.
 Each participant loads the same title independently. Playback depends on the provider and each viewer's access. **Playback options** also lets everyone pick a matching video on their own device. No file is uploaded. Choose matching editions and start another room when changing episodes.

## Run

- Run `npm ci`, `npm start`, and open the site at `http://localhost:3001`. Use separate browser profiles for testing. A localhost link is only usable on the same machine.
- Run `npm run test:party` for real Socket.IO and legacy WebSocket clients against an ephemeral local server. Set `PARTY_TEST_URL` to an isolated local Worker origin to exercise the same tests against that runtime.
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
<script src="/party-sync.js?v=2"></script>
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
      if (msg.state && !session.host) follow();
    }
  });
  function follow() {
    if (client.ready) player.apply({...client.state, time:client.target()}, .35);
  }
  player = partyVideo(video, (state, event) => {
    if (!client.host) {
      if (event === 'loadedmetadata') follow();
      return;
    }
    const op = {play:'play', pause:'pause', seeked:'seek', ended:'pause', ratechange:'sync'}[event];
    if (op) client.update(op, state);
  }, () => { notice.textContent = 'Press play to enable playback.'; });
};
</script>
```

## Room behaviour

- The invitation uses a random 10-character code in the URL fragment. Creation retries on an active-code collision. Anyone with the code or link can join an unlocked room up to its seat limit. The first frame establishes the host with a separate 32-byte key stored in the host tab's session storage. Keep WebSocket headers and payloads out of logs.
- The server validates the media identity, playback position and rate, assigns an increasing revision and timestamps each snapshot. It rejects guest playback commands. The browser estimates server time using heartbeats and corrects drift on playback updates.
- Up to 12 people including the host. Rooms expire after six hours. The host can end the session immediately. If the host drops, guests pause and the original tab can rejoin for 45 seconds after disconnection is detected. Rooms are temporary and do not survive server restarts or Worker replacement.
- The room client uses Socket.IO 4 over WebSocket. Both runtimes use the Socket.IO server. `party-engine.js` connects the Engine.IO transport to a Cloudflare WebSocket. The browser bundle `socket.io.min.js` comes from the installed `socket.io-client/dist` package, with the MIT license included. Keep the bundle version and the script URL in sync during upgrades.
- `party-node.js` and the Worker share `party-room.js`. The navigation button opens a dedicated room page, so the rest of the website loads no WebSocket code or room connections.
