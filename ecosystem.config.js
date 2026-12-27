module.exports = {
  apps: [
    {
      name: 'moviezone-pro',
      script: './server.js',
      instances: 1,             // Render-style single process keeps memory bounded
      exec_mode: 'fork',        // One worker only; cluster mode is unnecessary here
      //  DO NOT raise instances or switch to cluster mode. Watch party rooms,
      //  their rosters and the PeerJS voice registry are in-process state. PM2's
      //  round-robin would put two guests of the same room in two different
      //  workers, where they cannot see each other and voice never connects.
      //  server.js logs a warning if it detects cluster mode. Scaling out needs
      //  room-sticky routing (or the Cloudflare Durable Object path) first.
      autorestart: true,        // Crash hone par automatic instantly restart
      watch: false,             // Production me file watching false rakhte hain
      max_memory_restart: '384M', // Stay below Render's 512MB cap with room for spikes
      env: {
        NODE_ENV: 'production',
        PORT: 3000
      }
    }
  ]
};