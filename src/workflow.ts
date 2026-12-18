import { createOmega, createWorkflowCheckpointer, defineWorkflow, SqliteWorkflowRunStore, tool, toolStep } from '@future-agi/omega-core';
import type { Machine } from './machine.ts';
import { maxReworks } from './machine.ts';
import type { Step } from './ledger.ts';
import { steps } from './ledger.ts';
import { terminal } from './model.ts';
import { message } from './log.ts';

export async function runOne(path: string, machine: Machine): Promise<void> {
  if (terminal(machine.item.status)) return;
  const store = await SqliteWorkflowRunStore.open(path);
  try {
    const checkpointer = createWorkflowCheckpointer({ store, durability: 'sync' });
    const app = createOmega();
    const makeStep = (step: Step, attempt?: number) => {
      const id = attempt === undefined || attempt === 0 ? step : `${step}-${attempt}`;
      return toolStep(id, tool({
        name: `alibi_${id.replaceAll('-', '_')}`,
        description: `Alibi ${step} step`,
        async execute() {
          try { await machine.step(step, attempt); }
          catch (error) { throw new Error(machine.ledger.clean(message(error))); }
          return { status: machine.item.status, next: machine.item.step };
        },
      }), { arguments: {} });
    };
    const retries = Array.from({ length: maxReworks + 1 }, (_, attempt) => steps
      .filter(step => step !== 'prepare' && step !== 'close')
      .map(step => makeStep(step, attempt)));
    const workflow = defineWorkflow({ id: 'alibi-item-v1', name: 'Alibi one item',
      steps: [makeStep('prepare'), ...retries.flat(), makeStep('close')] });
    const run = await app.runWorkflow(workflow, { itemId: machine.item.id }, { threadId: machine.item.id, checkpointer });
    if (!terminal(machine.item.status)) {
      const error = Object.values(run.steps).find(step => step.error)?.error;
      throw new Error(`Item interrupted (${run.status}); rerun the same item to resume${error ? `: ${error}` : ''}`);
    }
  } finally { store.close(); }
}
