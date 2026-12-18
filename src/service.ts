import { setTimeout as delay } from 'node:timers/promises';
import { message } from './log.ts';

export const serviceBackoff = [1000, 2000, 4000];
export type Pause = (ms: number) => Promise<unknown>;

export async function retryService<T>(name: string, action: () => T | Promise<T>,
  report: (detail: string) => void, pause: Pause = delay): Promise<T> {
  for (const [index, ms] of serviceBackoff.entries()) {
    try { return await action(); }
    catch (error) {
      report(`${name}: ${message(error)}; retry ${index + 1}/${serviceBackoff.length} in ${ms} ms`);
      await pause(ms);
    }
  }
  try { return await action(); }
  catch (error) { throw new Error(`${name}: ${message(error)}; service retries exhausted, rerun to resume`); }
}
