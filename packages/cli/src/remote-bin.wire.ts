#!/usr/bin/env bun
import { startRemoteBinAdapter } from "@capcli/client";

startRemoteBinAdapter(import.meta.main, process.argv.slice(2));
