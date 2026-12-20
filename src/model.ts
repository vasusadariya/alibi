import { createHash } from 'node:crypto';
import { z } from 'zod';

export const issueSchema = z.object({
  key: z.string().min(1), rule: z.string().min(1), file: z.string().min(1),
  line: z.number().int().positive().nullable(), column: z.number().int().nonnegative().optional(), message: z.string().min(1),
});
export const planSchema = z.object({
  itemId: z.string().regex(/^[0-9a-f]{16}$/), issueKey: z.string().min(1), rule: z.string().min(1),
  file: z.string().min(1), line: z.number().int().positive(), functionName: z.string().min(1),
  risk: z.enum(['low', 'medium', 'high']), preserve: z.string().min(1), message: z.string().min(1).optional(),
  functionId: z.string().min(1).optional(), findings: z.array(issueSchema).min(1).optional(),
  proof: z.literal('type-only').optional(), retry: z.literal(true).optional(),
});
export const checkSchema = z.object({ name: z.string(), ok: z.boolean(), detail: z.string(), witnessDiagnostic: z.literal(true).optional() });
export const verdictSchema = z.object({
  itemId: planSchema.shape.itemId, stage: z.enum(['witness', 'fix', 'gate']), ok: z.boolean(),
  checks: z.array(checkSchema).min(1), explanation: z.string(),
});
export type Issue = z.infer<typeof issueSchema>;
export type Plan = z.infer<typeof planSchema>;
export type Check = z.infer<typeof checkSchema>;
export type Verdict = z.infer<typeof verdictSchema>;
export const shaSchema = z.string().regex(/^[a-f0-9]{40}$/);
export const prSchema = z.object({
  number: z.number().int().positive(), url: z.string().url(), headRefName: z.string(), headRefOid: shaSchema,
  baseRefName: z.string(), isDraft: z.boolean(), state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isCrossRepository: z.boolean(),
});
export type PR = z.infer<typeof prSchema>;
export type Status = 'queued' | 'claimed' | 'witnessed' | 'fixed' | 'gated' | 'merged' | 'dropped' | 'skipped';
export type Outcome = Extract<Status, 'merged' | 'dropped' | 'skipped'>;
export const terminal = (status: Status): status is Outcome => ['merged', 'dropped', 'skipped'].includes(status);
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const itemId = (...parts: string[]) => hash(JSON.stringify(parts)).slice(0, 16);
export const witnessPath = (plan: Plan) => `tests/alibi-${plan.itemId}.test.ts`;
export const runIdPattern = /\d{4}-\d{2}-\d{2}(?:-(?:[2-9]|[1-9]\d+))?/;
export const validRunId = new RegExp(`^${runIdPattern.source}$`);
const checkedRunId = (date: string) => {
  if (!validRunId.test(date)) throw new Error('Invalid run ID');
  return date;
};
export const nightBranch = (date: string) => `branch-night-${checkedRunId(date)}`;
export const itemBranch = (plan: Plan, date?: string) => ['alibi/', date ? checkedRunId(date) + '-' : '', plan.itemId, plan.retry ? '-retry' : ''].join('');
