import { spawn } from 'node:child_process';
import { once } from 'node:events';

// Both processes share the test supervisor's process group; reap the descendant before exiting.
process.on('SIGTERM', () => {});
const child = spawn('sleep', ['60'], { stdio: 'ignore' });
await once(child, 'spawn');
console.log(`group:${process.ppid}`);
await once(child, 'exit');
