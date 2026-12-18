import { runTirionChild } from './tirion-launch.ts';
import { tirionStateFolder } from './tirion-guard.ts';

try {
  process.exitCode = await runTirionChild(tirionStateFolder);
} catch {
  console.error('Alibi Tirion guard could not run Tirion');
  process.exitCode = 125;
}
