import { isAbsolute, relative, resolve } from 'node:path';

const fileTools = new Set(['read_slice', 'grep', 'glob', 'list_dir', 'tree_view', 'write_file', 'apply_patch', 'shell']);
export type Refusal = { tool?: string; path?: string };

function safePath(root: string, value: unknown, known: readonly string[]): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 512) return;
  const path = relative(root, resolve(root, value));
  if (!path) return '[worktree]';
  const outside = path === '..' || path.startsWith('../') || isAbsolute(path);
  if (path.split('/').includes('node_modules')) return outside ? '[outside worktree]/node_modules/[dependency]' : 'node_modules/[dependency]';
  if (outside) return '[outside worktree]';
  // Only echo paths already known to Alibi, never arbitrary names supplied by a model.
  return known.includes(path) ? path : '[path inside worktree]';
}

export function refusalReader(root: string, known: readonly string[] = []) {
  const calls = new Map<string, Refusal>();
  return (line: string): Refusal | undefined => {
    try {
      const { type, data } = JSON.parse(line);
      if (!data || typeof data !== 'object' || !['approval_denied', 'tool_call_started', 'tool_call_completed'].includes(type)) return;
      const id = data.call_id ?? data.toolCallId;
      const previous = typeof id === 'string' ? calls.get(id) : undefined;
      const name = data.tool_name ?? data.toolName ?? data.tool;
      const target = data.path ?? data.target ?? data.key?.path ?? data.arguments?.path ?? data.input?.path;
      const info = { tool: fileTools.has(name) ? name : previous?.tool,
        path: safePath(root, target, known) ?? previous?.path };
      if (type === 'approval_denied') return info;
      if (typeof id === 'string' && id.length <= 200 && (calls.size < 256 || calls.has(id))) calls.set(id, info);
    } catch { /* A malformed line supplies no evidence. */ }
  };
}

export function refusalFromLine(line: string, root: string): Refusal | undefined {
  return refusalReader(root)(line);
}
