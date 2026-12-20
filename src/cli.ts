#!/usr/bin/env node
import { program } from "./cli/commands.js";
import { RequestError } from "./core/errors.js";

program().parseAsync().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(error instanceof RequestError ? JSON.stringify(error.detail) : message);
  process.send?.(message);
  process.exitCode = 1;
});
