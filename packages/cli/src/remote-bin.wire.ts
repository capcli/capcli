#!/usr/bin/env bun
import { startRemoteBin } from "@capcli/client";
import { readProcessArgv } from "@capcli/runtime";

startRemoteBin(import.meta.main, readProcessArgv());
