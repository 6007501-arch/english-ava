module.exports = {
  apps: [{
    name: 'ailang',
    script: 'server/server.js',
    cwd: '/opt/ailang/app',
    instances: 1,
    autorestart: true,
    max_memory_restart: '200M',
    env: { NODE_ENV: 'production' }
  }]
};
