#!/usr/bin/env node
import { program } from "./cli/commands.js";

program().parseAsync().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.send?.(message);
  process.exitCode = 1;
});
