// Copy this file to `ecosystem.config.cjs` and adjust paths/user for your server.
// Usage: pm2 start ecosystem.config.cjs && pm2 save
module.exports = {
  apps: [
    {
      name: "agy-chat-bridge",
      script: "dist/index.js",
      cwd: __dirname,
      node_args: "--enable-source-maps",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "512M",
      env: {
        NODE_ENV: "production",
        BRIDGE_ENV_FILE: `${__dirname}/.env`,
        // Ensure `agy` (and optional `gws`) are in PATH:
        // HOME: "/home/youruser",
        // PATH: "/home/youruser/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      },
      out_file: `${__dirname}/data/pm2-out.log`,
      error_file: `${__dirname}/data/pm2-err.log`,
      merge_logs: true,
      time: true,
    },
    // Optional second bot (multi-persona / multi-workspace):
    // {
    //   name: "agy-assistant-bridge",
    //   script: "dist/index.js",
    //   cwd: __dirname,
    //   node_args: "--enable-source-maps",
    //   instances: 1,
    //   exec_mode: "fork",
    //   autorestart: true,
    //   watch: false,
    //   max_memory_restart: "512M",
    //   env: {
    //     NODE_ENV: "production",
    //     BRIDGE_ENV_FILE: `${__dirname}/.env.assistant`,
    //   },
    //   out_file: `${__dirname}/data-assistant/pm2-out.log`,
    //   error_file: `${__dirname}/data-assistant/pm2-err.log`,
    //   merge_logs: true,
    //   time: true,
    // },
  ],
};
