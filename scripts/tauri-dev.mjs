import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { run, logError } = require("@tauri-apps/cli/main.js");

const port = process.env.FUMIGIT_DEV_PORT ?? "1422";
process.env.FUMIGIT_DEV_PORT = port;

const config = JSON.stringify({
  build: { devUrl: `http://localhost:${port}` },
});

run(["dev", "--config", config], "pnpm run dev:app").catch((err) => {
  logError(err.message);
  process.exit(1);
});
