#!/usr/bin/env bun
import { startRemoteBinAdapter } from "./bin-main.wire.js";

startRemoteBinAdapter(import.meta.main);
