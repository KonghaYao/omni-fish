import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const hostPath = resolve(root, pkg.exports['.']);
const clientPath = resolve(root, pkg.exports['./client']);

for (const file of [hostPath, clientPath]) {
  if (!existsSync(file)) throw new Error(`missing build artifact: ${file}`);
}

const clientSource = readFileSync(clientPath, 'utf8');
const clientAst = ts.createSourceFile('dist/client.js', clientSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const hasModuleSyntax = clientAst.statements.some(
  (statement) =>
    ts.isImportDeclaration(statement) ||
    ts.isExportDeclaration(statement) ||
    ts.isExportAssignment(statement) ||
    ts.isImportEqualsDeclaration(statement),
);
if (hasModuleSyntax) throw new Error('dist/client.js must remain a classic browser script, not an ES module');
if (!clientSource.includes('__ModuleLoader__'))
  throw new Error('dist/client.js does not register with the client module loader');

const hostSource = readFileSync(hostPath, 'utf8');
if (!/\bexport\s+(?:async\s+)?function\s+apply\b/.test(hostSource)) throw new Error('dist/index.js must export apply');
if (!/\bexport\s+const\s+inject\b/.test(hostSource)) throw new Error('dist/index.js must export inject');

console.log('omni-fish build artifacts verified');
