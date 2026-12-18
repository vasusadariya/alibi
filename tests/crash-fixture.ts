import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openFakeItem } from './fake-item.ts';

const root = process.argv[2];
const fixture = openFakeItem(root);
fixture.ops.merge = (_number, sha) => {
  writeFileSync(join(root, 'fake-github-merge'), sha);
  process.kill(process.pid, 'SIGKILL');
};
await fixture.run();
fixture.close();
