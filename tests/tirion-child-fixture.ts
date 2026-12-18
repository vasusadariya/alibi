import { resolve } from 'node:path';
import { runTirionChild } from '../src/tirion-launch.ts';

process.exitCode = await runTirionChild(resolve(process.cwd(), '..'));
