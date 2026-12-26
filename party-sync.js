/* Browser transport. No sockets until somebody chooses to host or join. */
class PartySync {
  constructor({room, key, media, name, settings, pass, onEvent, endpoint = '/api/party-io'}) {
    this.room = room;
    this.key = key;
    this.media = media;
    this.onEvent = onEvent;
    this.offset = 0;
    this.rev = -1;
    this.socket = io(location.origin, {
      path:endpoint, transports:['websocket'], protocols:['mz.'+room], forceNew:true,
      autoConnect:false, reconnectionAttempts:6, reconnectionDelay:500, reconnectionDelayMax:5000, timeout:6000
    });
    const socket = this.socket;
    const heartbeat = () => this.send({op:'ping', sent:Date.now()});
    let samples = [];
    this.listeners = new AbortController();
    const options = {signal:this.listeners.signal};
    window.addEventListener('offline', () => socket.io.engine?.close(), options);
    const refresh = () => {
      if (this.stopped) return;
      if (!socket.connected) socket.connect();
      else if (this.ready) {
        samples = [];
        heartbeat();
      }
    };
    window.addEventListener('online', refresh, options);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refresh();
    }, options);
    const offline = () => {
      clearInterval(this.pings);
      clearTimeout(this.probe);
      clearTimeout(this.seekTimer);
      this.ready=false;
      if (!this.stopped) this.onEvent({op:'offline'},this);
    };
    const close = ({reason,code}) => {
      if (this.stopped) return;
      this.stop();
      this.onEvent({op:'closed',reason,code},this);
    };
    socket.on('connect', () => {
      socket.emit('party',{op:this.media?'create':'join',key,media:this.media,name,settings,pass});
    });
    socket.on('party',msg => {
      if (this.stopped) return;
      const now=Date.now();
      if (msg.op==='welcome') {
        this.media=undefined;
        this.host=msg.host;
        this.id=msg.id;
        this.ready=true;
        this.offset=msg.now-now;
        this.rev=-1;
        heartbeat();
        samples=[];
        // After admission keep trying through network outages, with Socket.IO backoff.
        socket.io.reconnectionAttempts(Infinity);
        this.probe=setTimeout(heartbeat,350);
        this.pings=setInterval(heartbeat,4000);
      }
      if (msg.op==='pong') {
        const rtt=now-msg.sent;
        if (rtt<0 || rtt>2000) return;
        samples.push({rtt,offset:msg.now-(now+msg.sent)/2});
        if (samples.length>6) samples.shift();
        const best=samples.reduce((a,b)=>a.rtt<b.rtt?a:b);
        this.offset=best.offset;
        this.rtt=best.rtt;
      }
      if (msg.state) {
        if (msg.rev<this.rev) return;
        this.state=msg.state;
        this.rev=msg.rev;
      }
      this.onEvent(msg,this);
    });
    socket.on('party:close',event=>{
      if (event.code===4008 && this.ready) {
        // A sleeping tab can outlive its server-side socket. Rejoin with
        // the same credentials once, then use the normal network backoff.
        socket.disconnect();
        this.retry=setTimeout(refresh,500);
      } else close(event);
    });
    socket.on('disconnect',why=>{
      if (why==='io server disconnect') close({reason:'Room closed'});
      else offline();
    });
    socket.on('connect_error',offline);
    socket.io.on('reconnect_failed',()=>close({reason:'Could not connect. Check your network and try again.'}));
    socket.connect();
  }

  static random(bytes = 16) {
    return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2,'0')).join('');
  }

  static code() {
    const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(10)), b => alphabet[b & 31]).join('');
  }

  send(packet) {
    if (this.socket.connected && this.ready) this.socket.emit('party',packet);
  }

  // Publish a full snapshot so a dropped event is repaired on the next sample.
  update(op, {time, playing, rate = 1}) {
    if (!this.ready || !this.host) return;
    const packet={op,time,playing,rate,source:this.state.source,sampledAt:Date.now()+this.offset};
    clearTimeout(this.seekTimer);
    const publish=()=>{
      if (packet.source!==this.state.source) return;
      this.lastControl=performance.now();
      this.send(packet);
    };
    // Coalesce rapid scrubbing without delaying a play or pause.
    const delay=90-(performance.now()-(this.lastControl ?? -Infinity));
    if (op==='seek' && delay>0) this.seekTimer=setTimeout(publish,delay);
    else publish();
  }

  target() {
    const s = this.state;
    return s.time + (s.playing ? Math.max(0, Date.now()+this.offset-s.at)*s.rate/1000 : 0);
  }

  stop() {
    this.stopped=true;
    this.ready=false;
    clearInterval(this.pings);
    clearTimeout(this.probe);
    clearTimeout(this.seekTimer);
    clearTimeout(this.retry);
    this.listeners.abort();
    this.socket.disconnect();
  }

  leave() {
    this.send({op:'leave'});
    this.stop();
  }
}
