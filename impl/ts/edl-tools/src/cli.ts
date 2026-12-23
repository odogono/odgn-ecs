#!/usr/bin/env node
import { exit } from 'node:process';

import { runCli } from './cli-main';

exit(runCli(process.argv.slice(2)));
