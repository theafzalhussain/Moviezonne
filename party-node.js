'use strict';
const { Server } = require('socket.io');
const { WebSocketServer } = require('ws');
const { PartyRoom, allowParty } = require('./party-room');

function attachParty(server) {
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
