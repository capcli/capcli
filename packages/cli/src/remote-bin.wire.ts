#!/usr/bin/env bun
import { startRemoteBinAdapter } from "@capcli/client";
import { readProcessArgv } from "./argv.adapter.js";

startRemoteBinAdapter(import.meta.main, readProcessArgv());
