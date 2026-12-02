#!/usr/bin/env node
// Launcher: run the TypeScript CLI through tsx's loader (no build step for the server).
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`preview needs Node.js 22.13 or newer (this is ${process.version}): it stores reviews with Node's built-in SQLite.`);
  process.exit(1);
}
const { register } = await import("tsx/esm/api");
register();
await import("../server/cli.ts");
