import type { Item } from './ledger.ts';
import type { Clean } from './log.ts';
import type { Plan } from './model.ts';
import { evidence } from './evidence.ts';

export type Review = { title: string; body: string };

export function prReview(project: string, branch: string, item: Item, plan: Plan, clean: Clean): Review {
  const plain = (value: string) => evidence(value, clean);
  const literal = (value: string) => plain(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_{}[\]@]/g, String.raw`\$&`);
  const link = (key: string) => {
    const issue = new URL('https://sonarcloud.io/project/issues');
    issue.search = new URLSearchParams({ id: project, branch, issues: key, open: key }).toString();
    return `[SonarQube issue](${issue.href})`;
  };
  const analysis = item.gateResult && new URL('https://sonarcloud.io/api/qualitygates/project_status');
  if (analysis && item.gateResult) analysis.searchParams.set('analysisId', item.gateResult.analysisId);
  const [preserve, legacyMessage] = plan.preserve.split(' SonarQube finding: ');
  const witness = item.witnessChecks?.find(check => check.name === 'mutants');
  const typeProof = item.fixChecks?.find(check => check.name === 'emitted JavaScript' && check.ok);
  const checks = [...item.witnessChecks ?? [], ...item.fixChecks ?? []];
  const gateStatus = item.gateResult?.ok ? 'OK' : 'ERROR';
  return {
    title: plain(`${plan.rule}: ${plan.functionName}`).replace(/\s+/g, ' ').slice(0, 240),
    body: [
      'Written by Tirion and checked by Alibi.', '',
      `**Finding:** ${literal(plan.message ?? legacyMessage ?? 'See the linked SonarQube issue.')}`,
      `**Location:** ${literal(plan.file)}:${plan.line}`,
      `**Preserved:** ${literal(preserve)}`,
      typeProof ? `**Type-only proof:** ${literal(typeProof.detail)}; no mutants required.`
        : `**Witness:** ${witness ? literal(witness.detail.replace(/(\d+ of \d+) caught/, '$1 breaks caught')) : 'Not recorded'}`,
      `**Reworks:** ${item.reworks}`, '',
      '**Checks run**', ...checks.map(check => `- ${literal(check.name)}: ${check.ok ? 'passed' : 'failed'} — ${literal(check.detail)}`),
      '', ...(plan.findings?.map(issue => `- ${link(issue.key)}: ${literal(plan.file)}:${issue.line} — ${literal(issue.message)}`)
        ?? [link(plan.issueKey)]),
      analysis ? `[Exact SonarQube analysis gate](${analysis.href}): **${gateStatus}**` : 'Exact SonarQube analysis pending.',
      item.gateResult?.ok === false ? literal(item.gateResult.detail) : '',
    ].join('\n'),
  };
}
