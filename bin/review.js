#!/usr/bin/env node
// Launcher: run the TypeScript CLI through tsx's loader (no build step for the server).
import { register } from "tsx/esm/api";
register();
await import("../server/cli.ts");
