import { isBuiltin } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import ts from 'typescript';

const root = resolve('packages/core/src');
const imports = node => ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
let failed = false;

for (const file of readdirSync(root, { recursive: true }).filter(file => file.endsWith('.ts'))) {
  const [context, layer] = file.split(sep);
  const source = ts.createSourceFile(file, readFileSync(resolve(root, file), 'utf8'), ts.ScriptTarget.Latest);
  function visit(node) {
    const specifier = imports(node) ? node.moduleSpecifier :
      ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
    if (specifier && ts.isStringLiteral(specifier)) {
      const name = specifier.text;
      const localImport = name.startsWith('.') ? resolve(root, dirname(file), name) : '';
      const boundary = layer === 'domain' ? resolve(root, context, layer) : root;
      if (!isBuiltin(name) && !localImport.startsWith(boundary + sep)) {
        console.error(`${file}: ${name} crosses the ${layer} dependency boundary`);
        failed = true;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
if (failed) process.exitCode = 1;
