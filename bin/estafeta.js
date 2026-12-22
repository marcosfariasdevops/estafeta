#!/usr/bin/env node
import { main } from "../dist/cli.js";

// the reader of a pipe may stop early, as in "estafeta profiles | head -1"
for (const stream of [process.stdout, process.stderr])
  stream.on("error", (error) => {
    if (error.code !== "EPIPE") throw error;
  });
process.exitCode = main(process.argv.slice(2));
