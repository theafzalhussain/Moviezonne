'use strict';
const { Server } = require('socket.io');
const { WebSocketServer } = require('ws');
const crypto = require('node:crypto');
const { PartyRoom, allowParty } = require('./party-room');

// Self-hosted PeerJS signalling. Offers, answers and ICE candidates are far too
// large for the 1024-byte room frame, so they get their own endpoint on this
// same server instead of the public 0.peerjs.com cloud: no third-party
// dependency, no shared rate limit, and the traffic never leaves our origin.
// Discovery is off, so the endpoint cannot be asked who is connected, and a
// browser only answers identities its own room roster vouched for.
const PEER_PATH = '/api/party-peer';
function attachPartyPeer(app, server) {
  let sockets = null, wsPath = '';
  let peerServer;
  try { peerServer = require('peer').ExpressPeerServer(server, {
    path: '/',
    key: 'peerjs',
    allow_discovery: false,
    concurrent_limit: 2048,
    alive_timeout: 30000,
    expire_timeout: 10000,
    generateClientId: () => 'mz' + crypto.randomBytes(12).toString('hex'),
    corsOptions: { origin: false },
    // Hand PeerServer a detached socket server instead of letting it bind one
    // to the shared HTTP server. A path-bound ws server attached to a server
    // answers 400 and destroys the socket for every upgrade whose path it does
    // not recognise, which from this process would mean the room socket, the
    // legacy watch-party socket and the review feed. Routing the upgrade here
    // keeps each endpoint to its own path and leaves the others alone.
    createWebSocketServer(options) {
      wsPath = options.path;
      sockets = new WebSocketServer({ noServer:true, maxPayload:65536, perMessageDeflate:false });
      return sockets;
    }
  }); } catch (err) {
    // The room, chat and playback sync must still work without voice.
    console.warn('Watch party voice chat disabled:', err.message);
    return () => {};
  }
  peerServer.on('error', err => console.warn('Party peer signalling:', err.message));
  // Mounting is what builds the socket server above, so it has to come first.
  app.use(PEER_PATH, peerServer);
  server.on('upgrade', (req, socket, head) => {
    if (!sockets || req.url.split('?')[0] !== wsPath) return;
    sockets.handleUpgrade(req, socket, head, ws => sockets.emit('connection', ws, req));
  });
  return () => { if (sockets) sockets.close(); };
}

function attachParty(server) {
  // Rooms, their rosters and the PeerJS registry all live in this process's
  // memory. Under PM2 cluster mode the load balancer spreads connections for
  // the SAME room across workers, so two guests can land in two different
  // copies of the room and simply never see each other. Nothing crashes, which
  // is exactly why it is worth saying out loud.
  if (process.env.NODE_APP_INSTANCE || process.env.pm_exec_mode === 'cluster_mode') {
    console.warn('\u26a0  Watch party is running under PM2 cluster mode (instance ' +
      (process.env.NODE_APP_INSTANCE || '?') + '). Rooms and voice chat need a single ' +
      'process: set instances:1 and exec_mode:"fork" in ecosystem.config.js, or route ' +
      'every connection for a room to one worker.');
  }
  const rooms = new Map();
  const getRoom = id => {
    if (!rooms.has(id)) rooms.set(id, new PartyRoom(() => rooms.delete(id)));
    return rooms.get(id);
  };
  const io = new Server(server, {
    path:'/api/party-io', transports:['websocket'], serveClient:false, destroyUpgrade:false,
    maxHttpBufferSize:2048, connectTimeout:8000, pingInterval:12000, pingTimeout:10000,
    allowRequest(req, done) {
      const id = req.headers['sec-websocket-protocol'];
      done(null, allowParty(req.headers.origin,req.headers.host,id) && io.engine.clientsCount < 2048 &&
        (rooms.has(id) || rooms.size < 512));
    }
  });
  io.on('connection', client => getRoom(client.request.headers['sec-websocket-protocol']).attachIO(client));
  const sockets = new WebSocketServer({ noServer:true, maxPayload:1024, perMessageDeflate:false });
  server.on('upgrade', (req, socket, head) => {
    const id = req.headers['sec-websocket-protocol'];
    // Socket.IO, the review feed and the PeerJS signalling server each own an
    // upgrade listener of their own. Leaving their paths alone here is what
    // stops this handler from closing their sockets before they are handled.
    if (req.url.startsWith('/api/party-io/') || req.url.startsWith('/api/reviews/live') ||
        req.url.startsWith(PEER_PATH + '/')) return;
    if (req.url !== '/api/watch-party' || !allowParty(req.headers.origin, req.headers.host, id) ||
        sockets.clients.size >= 2048 || (!rooms.has(id) && rooms.size >= 512)) {
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
    sockets.handleUpgrade(req, socket, head, ws => {
      getRoom(id).attach(ws);
    });
  });
  return () => {
    for (const room of rooms.values()) room.end('Server restarting');
    io.engine.close();
    sockets.close();
  };
}
module.exports = { attachParty, attachPartyPeer, PEER_PATH };
