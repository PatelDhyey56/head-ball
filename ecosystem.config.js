
module.exports = {
    apps: [
        {
            name: "headball-server",
            cwd: "./",
            script: "npm",
            args: "run start",
            instances: 1,
            exec_mode: "fork",
            autorestart: true,
            watch: false,
            env_production: {
                NODE_ENV: "production",
                PORT: 4020
            }
        },
        {
            name: "headball-client",
            cwd: "./",
            script: "node_modules/serve/build/main.js",
            args: "-s client/dist -l 4019",
            instances: 1,
            exec_mode: "fork",
            autorestart: true,
            watch: false,
            env_production: {
                NODE_ENV: "production"
            }
        }
    ]
};
