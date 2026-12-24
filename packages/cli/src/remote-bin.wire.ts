#!/usr/bin/env bun
import { startRemoteBin } from "@capcli/client";
import { readProcessArgv } from "./argv.adapter.js";

startRemoteBin(import.meta.main, readProcessArgv());
