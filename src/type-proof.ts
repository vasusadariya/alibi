import { resolve } from 'node:path';
import ts from 'typescript';
import type { Check } from './model.ts';

export const emitCheck = 'emitted JavaScript';

export function sameEmit(root: string, file: string, original: string, compiler = ts): Check {
  const fail = (detail: string): Check => ({ name: emitCheck, ok: false, detail });
  const config = compiler.readConfigFile(resolve(root, 'tsconfig.json'), compiler.sys.readFile);
  if (config.error) return fail('Cannot read TypeScript project config for emit proof');
  const parsed = compiler.parseJsonConfigFileContent(config.config, compiler.sys, root);
  if (parsed.errors.length) return fail('Cannot parse TypeScript project config for emit proof');
  const target = resolve(root, file);
  const options: ts.CompilerOptions = { ...parsed.options, noEmit: false, noEmitOnError: false,
    emitDeclarationOnly: false };
  const emit = (before: boolean) => {
    const outputs = new Map<string, string>();
    let emittedTarget = false;
    const host = compiler.createCompilerHost(options);
    const read = host.readFile.bind(host);
    host.readFile = path => before && resolve(root, path) === target ? original : read(path);
    const program = compiler.createProgram({ rootNames: parsed.fileNames, options, host, projectReferences: parsed.projectReferences });
    const result = program.emit(undefined, (path, text, bom, _error, sources) => {
      if (!/\.(?:[cm]?js|jsx)$/i.test(path)) return;
      emittedTarget ||= sources?.some(source => resolve(root, source.fileName) === target) ?? false;
      outputs.set(path, `${bom ? '\ufeff' : ''}${text}`);
    });
    return result.emitSkipped || result.diagnostics.some(diag => diag.category === compiler.DiagnosticCategory.Error) || !emittedTarget
      ? undefined : outputs;
  };
  const before = emit(true), after = emit(false);
  if (!before || !after) return fail('JavaScript emit proof unavailable for the flagged file');
  if (before.size !== after.size || [...before].some(([path, text]) => after.get(path) !== text)) {
    return fail('Emitted JavaScript differs from the old code');
  }
  return { name: emitCheck, ok: true, detail: 'Emitted JavaScript is byte-identical before and after' };
}
