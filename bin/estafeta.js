#!/usr/bin/env node
import { main } from "../dist/cli.js";

// the reader of a pipe may stop early, as in "estafeta profiles | head -1"
process.stdout.on("error", (error) => {
  if (error.code !== "EPIPE") throw error;
});
process.exitCode = main(process.argv.slice(2));
