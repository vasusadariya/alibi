import { command } from './process.ts';
import { Halt } from './service.ts';

export type Power = { source: 'ac' | 'battery'; charge?: number };

export function parsePower(text: string): Power | undefined {
  const label = /Now drawing from '(AC Power|Battery Power)'/.exec(text)?.[1];
  if (!label) return;
  const charge = /(?:^|\s)(\d{1,3})%\s*;/m.exec(text)?.[1];
  const percent = charge === undefined ? undefined : Number(charge);
  return { source: label === 'AC Power' ? 'ac' : 'battery', charge: percent !== undefined && percent <= 100 ? percent : undefined };
}

export function macPower(): Power | undefined {
  if (process.platform !== 'darwin') return;
  const result = command('/usr/bin/pmset', ['-g', 'batt'], process.cwd());
  return result.code === 0 ? parsePower(result.stdout) : undefined;
}

export function requireAC(power: Power | undefined): void {
  if (!power) throw new Halt('Cannot determine macOS power source. Connect AC power and keep the lid open.');
  if (power.source === 'battery') throw new Halt('Alibi will not start on battery. Connect AC power and keep the lid open.');
}
