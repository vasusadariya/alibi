import { z } from 'zod';
import type { Ask } from './crew.ts';
import type { Item, Run } from './ledger.ts';
import type { Clean, Emit } from './log.ts';
import { droppedCount, merged, rankedPRs, reviewShortlistSize } from './report-facts.ts';

const prose = z.string().trim().min(1).max(280).refine(text =>
  !/[\p{N}\p{Cc}\p{Cf}<>\[\]`@*_\\#]|(?:https?:|www\.)/iu.test(text));
const sentence = prose.refine(text => /^[^.!?]+[.!?]$/u.test(text));
const answer = z.object({ headline: prose, summary: z.array(sentence).min(2).max(4),
  priorities: z.array(z.object({ pr: z.number().int().positive(), why: sentence }).strict()).max(3) }).strict();
export type ReporterAnswer = z.infer<typeof answer>;

// A free-form claim cannot reliably be classified by a keyword filter. For a
// zero-merge night accept only these neutral phrases, in any valid combination.
const noMergeProse = [ 'No fixes landed overnight', 'Review pending', 'No fixes landed overnight.',
  'Check the recorded outcomes before taking another pass.', 'Review the recorded evidence before deciding what to retry.',
  'Check where this attempt stopped.' ];

export function validateReporter(text: string, known: Set<number>, hasMerges: boolean): ReporterAnswer {
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw new Error('Expected JSON only'); }
  const result = answer.safeParse(json);
  if (!result.success) throw new Error('Invalid Reporter schema or prose');
  const { headline, summary, priorities } = result.data;
  const remaining = new Set(known);
  if (priorities.some(({ pr }) => !remaining.delete(pr))) throw new Error('Unknown or duplicate PR');
  if (!hasMerges && [headline, ...summary, ...priorities.map(row => row.why)].some(line => !noMergeProse.includes(line))) {
    throw new Error('Unverified outcome prose for a night with no merges');
  }
  return result.data;
}

export async function reporter(run: Run, items: Item[], ask: Ask, clean: Clean, event: Emit,
  limit = 60_000): Promise<NonNullable<Run['reporter']>> {
  const prs = rankedPRs(items).slice(0, reviewShortlistSize).map(({ url: _url, ...entry }) => entry);
  const merges = merged(items).length;
  const facts = { merges, dropped: droppedCount(items), before: run.before, after: run.after,
    stop: run.stop, outage: Boolean(run.outage || run.retries || run.time.outage), crashes: run.crashes,
    prs, ...(!merges ? { allowedProse: noMergeProse } : {}) };
  const input = clean(JSON.stringify(facts));
  let problem: string | undefined;
  const end = Date.now() + limit;
  for (let attempt = 1; attempt <= 2 && Date.now() < end; attempt++) {
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('Reporter timed out')); },
          Math.min(end - Date.now(), attempt === 1 ? Math.ceil(limit / 2) : limit));
      });
      event('agent step-start', { agent: 'reporter', attempt });
      try {
        const text = await Promise.race([timeout, ask('reporter', `${run.date}:reporter:${attempt}`,
          JSON.stringify({ facts: JSON.parse(input), previousRejection: problem }), controller.signal)]);
        const accepted = validateReporter(text, new Set(prs.map(row => row.pr)), merges > 0);
        const safe = validateReporter(clean(JSON.stringify(accepted)), new Set(prs.map(row => row.pr)), merges > 0);
        return { origin: 'model', answer: safe };
      } catch (error) {
        problem = ['Expected JSON only', 'Invalid Reporter schema or prose', 'Unknown or duplicate PR',
          'Unverified outcome prose for a night with no merges', 'Reporter timed out']
          .find(reason => error instanceof Error && error.message === reason) ?? 'Reporter call failed';
        event('agent step-error', { agent: 'reporter', attempt, detail: problem });
      } finally { clearTimeout(timer); }
  }
  return { origin: 'fallback' };
}
