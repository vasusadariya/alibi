import { z } from 'zod';
import { InvalidAnswer, parseAnswer, type Ask } from './crew.ts';
import type { Item, Run } from './ledger.ts';
import type { Clean, Emit } from './log.ts';
import { droppedCount, merged, rankedPRs, reviewShortlistSize } from './report-facts.ts';

const prose = z.string().trim().min(1, 'write non-empty prose').max(280, 'use at most 280 characters')
  .refine(text => !/\p{N}/u.test(text), 'remove digits from prose')
  .refine(text => !/[\p{Cc}\p{Cf}<>\[\]`@*_\\#]|(?:https?:|www\.)/iu.test(text), 'use plain text without links, markup, backticks, or control characters');
const sentence = prose.refine(text => /^[^.!?]+[.!?]$/u.test(text),
  'write one sentence ending in a period, question mark or exclamation mark, with no dots or other sentence endings inside it');
const answer = z.object({ headline: prose,
  summary: z.array(sentence).min(2, 'provide two to four sentences').max(4, 'provide two to four sentences'),
  priorities: z.array(z.object({ pr: z.number().int('use a whole PR number').positive('use a positive PR number'), why: sentence }).strict())
    .max(3, 'provide at most three review choices') }).strict();
export type ReporterAnswer = z.infer<typeof answer>;

// A free-form claim cannot reliably be classified by a keyword filter. For a
// zero-merge night accept only these neutral phrases, in any valid combination.
const noMergeProse = [ 'No fixes landed overnight', 'Review pending', 'No fixes landed overnight.',
  'Check the recorded outcomes before taking another pass.', 'Review the recorded evidence before deciding what to retry.',
  'Check where this attempt stopped.' ];

function describeIssue(issue: z.ZodIssue): string {
  const allowed = ['headline', 'summary', 'priorities', 'pr', 'why'];
  const field = issue.path.map(part => typeof part === 'number' ? `[${part}]` : allowed.includes(part) ? `.${part}` : '.field')
    .join('').replace(/^\./, '') || 'answer';
  // Do not forward arbitrary keys or schema messages that quote model text.
  const detail = issue.code === 'unrecognized_keys' ? 'remove unexpected fields'
    : issue.code === 'invalid_type' ? `expected ${issue.expected}` : issue.message;
  return `${field}: ${detail}`;
}

export function validateReporter(text: string, known: Set<number>, hasMerges: boolean): ReporterAnswer {
  const result = parseAnswer(text, answer, describeIssue);
  const { headline, summary, priorities } = result;
  const seen = new Set<number>();
  for (const [index, { pr }] of priorities.entries()) {
    if (!known.has(pr)) throw new InvalidAnswer(`priorities[${index}].pr: choose a PR from the supplied shortlist`);
    if (seen.has(pr)) throw new InvalidAnswer(`priorities[${index}].pr: do not repeat a PR`);
    seen.add(pr);
  }
  if (!hasMerges) {
    const fields = [['headline', headline], ...summary.map((line, index) => [`summary[${index}]`, line]),
      ...priorities.map(({ why }, index) => [`priorities[${index}].why`, why])];
    const rejected = fields.find(([, line]) => !noMergeProse.includes(line));
    if (rejected) throw new InvalidAnswer(`${rejected[0]}: use only the supplied neutral phrases when no fixes merged`);
  }
  return result;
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
        timer = setTimeout(() => { reject(new InvalidAnswer('Reporter timed out')); controller.abort(); },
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
        problem = error instanceof InvalidAnswer ? error.message : 'Reporter call failed';
        event('agent step-error', { agent: 'reporter', attempt, detail: problem });
      } finally { clearTimeout(timer); }
  }
  return { origin: 'fallback' };
}
