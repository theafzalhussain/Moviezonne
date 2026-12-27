'use strict';
const { Server } = require('socket.io');
const { WebSocketServer } = require('ws');
const { PartyRoom, allowParty, FRAME_MAX } = require('./party-room');

// Transport ceiling. The room protocol itself stays tiny; the headroom exists
// because voice and video signalling travels on this same socket, and one
// WebRTC session description is a few kilobytes. party-room.js still holds
// chat and playback control to 1024 bytes, so this does not loosen those.
const WIRE_MAX = FRAME_MAX + 2048;

function attachParty(server) {
  // Rooms and their call rosters live in this process's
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
    maxHttpBufferSize:WIRE_MAX, connectTimeout:8000, pingInterval:12000, pingTimeout:10000,
    allowRequest(req, done) {
      const id = req.headers['sec-websocket-protocol'];
      done(null, allowParty(req.headers.origin,req.headers.host,id) && io.engine.clientsCount < 2048 &&
        (rooms.has(id) || rooms.size < 512));
    }
  });
  io.on('connection', client => getRoom(client.request.headers['sec-websocket-protocol']).attachIO(client));
  const sockets = new WebSocketServer({ noServer:true, maxPayload:WIRE_MAX, perMessageDeflate:false });
  server.on('upgrade', (req, socket, head) => {
    const id = req.headers['sec-websocket-protocol'];
    // Socket.IO, the review feed and this handler each own an upgrade listener.
    // Socket.IO and the review feed each own an upgrade listener of their own.
    // Leaving their paths alone here is what stops this handler from closing
    // their sockets before they are handled.
    if (req.url.startsWith('/api/party-io/') || req.url.startsWith('/api/reviews/live')) return;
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
module.exports = { attachParty };
