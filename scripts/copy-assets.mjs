#!/usr/bin/env node
// The dashboard's page, script and stylesheet are plain files, not TypeScript.
// tsc does not copy them, so the build does.
import { cpSync } from "node:fs";
import { fileURLToPath } from "node:url";

const from = fileURLToPath(new URL("../src/dashboard", import.meta.url));
const to = fileURLToPath(new URL("../dist/dashboard", import.meta.url));
cpSync(from, to, { recursive: true });
