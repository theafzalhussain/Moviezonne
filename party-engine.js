'use strict';
// Bind Socket.IO and the official Engine.IO packet parser to a Worker WebSocket.
// The Durable Object already routes and accepts the upgrade for this room.
const { EventEmitter } = require('node:events');
const { Server } = require('socket.io');
const { Socket, Transport } = require('engine.io');
const { FRAME_MAX } = require('./party-room');

// Matches party-node.js: room messages stay small, but voice signalling shares
// this socket and a WebRTC description is a few kilobytes.
const WIRE_MAX = FRAME_MAX + 2048;

class WorkerTransport extends Transport {
  constructor(req, ws) {
    super(req);
    this.ws = ws;
    this.writable = true;
    ws.addEventListener('message', ({data}) => {
      if (typeof data !== 'string' || data.length > WIRE_MAX) return this.close();
      this.onData(data);
    });
    ws.addEventListener('error', () => this.onError('WebSocket error'));
    ws.addEventListener('close', () => this.onClose());
  }
  get name() { return 'websocket'; }
  send(packets) {
    for (const packet of packets) {
      this.parser.encodePacket(packet, false, data => {
        if (this.ws.readyState === 1) this.ws.send(data);
      });
    }
    this.emit('drain');
  }
  doClose(done) {
    if (this.ws.readyState === 1) this.ws.close(1000);
    done();
  }
}

module.exports = function acceptPartySocket(ws,room) {
  if (!room.engine) {
    const engine = room.engine = new EventEmitter();
    engine.opts = {transports:['websocket'],pingInterval:12000,pingTimeout:10000,maxHttpBufferSize:WIRE_MAX};
    engine.upgrades = () => [];
    const io = new Server({serveClient:false,connectTimeout:8000});
    io.bind(engine);
    io.on('connection', client => room.attachIO(client));
  }
  const req = {_query:{EIO:'4'}, headers:{}, connection:{encrypted:true}};
  const transport = new WorkerTransport(req,ws);
  const socket = new Socket(crypto.randomUUID(),room.engine,transport,req,4);
  room.engine.emit('connection',socket);
};
