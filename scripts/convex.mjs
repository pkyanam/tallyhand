// `npm run convex -- <command>`: the Convex CLI with its telemetry off.
//   CI=1              the only thing that stops its crash reports to Sentry. The
//                     CLI has no documented switch. It also stops it from writing
//                     agent instructions into this repository.
//   DISABLE_BEACON=1  stops the hourly usage ping from a local Convex backend.
import { spawnSync } from "node:child_process";

const { status } = spawnSync(process.execPath, ["node_modules/convex/bin/main.js", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, CI: "1", DISABLE_BEACON: "1" },
});
process.exit(status ?? 1);
