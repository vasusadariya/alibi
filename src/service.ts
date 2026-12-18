import { setTimeout as delay } from 'node:timers/promises';
import { message } from './log.ts';

export const serviceBackoff = [1000, 2000, 4000];
export type Pause = (ms: number) => Promise<unknown>;
export type Retry = <T>(name: string, action: () => T | Promise<T>) => Promise<T>;
export class NightStop extends Error {}
export class Outage extends Error {}
export class Halt extends Error {}
export const outageMinutes = (attempt: number) => [1, 5, 15][attempt] ?? 30;

export async function retryService<T>(name: string, action: () => T | Promise<T>,
  report: (detail: string) => void, pause: Pause = delay): Promise<T> {
  for (const [index, ms] of serviceBackoff.entries()) {
    try { return await action(); }
    catch (error) {
      if (error instanceof NightStop || error instanceof Halt) throw error;
      report(`${name}: ${message(error)}; retry ${index + 1}/${serviceBackoff.length} in ${ms} ms`);
      await pause(ms);
    }
  }
  try { return await action(); }
  catch (error) {
    if (error instanceof NightStop || error instanceof Halt) throw error;
    throw new Outage(`${name}: ${message(error)}; service retries exhausted, rerun to resume`);
  }
}
