const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const methods = new Set(['get', 'post', 'put', 'patch', 'delete']);
const parse = file => ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
const literal = node => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
function walk(node, visit) { visit(node); ts.forEachChild(node, child => walk(child, visit)); }
function resolveModuleFile(fromFile, specifier) {
  if (!specifier || !specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function extractRelativeImports(source, file) {
  const imports = {};
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !node.importClause) continue;
    const resolved = resolveModuleFile(file, node.moduleSpecifier.text);
    if (!resolved) continue;
    if (node.importClause.name) imports[node.importClause.name.text] = resolved;
    for (const binding of node.importClause.namedBindings?.elements || []) imports[binding.name.text] = resolved;
  }
  return imports;
}

function collectRoutes(file, basePrefix, routes, visited) {
  const visitKey = `${file}::${basePrefix}`;
  if (visited.has(visitKey)) return;
  visited.add(visitKey);

  const source = parse(file);
  const imports = extractRelativeImports(source, file);

  walk(source, node => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const fn = node.expression.name.text;
    if (methods.has(fn)) {
      const suffix = literal(node.arguments[0]);
      if (suffix === null) return;
      const fullPath = `${basePrefix}/${suffix}`.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
      routes.push({
        method: fn.toUpperCase(),
        path: fullPath,
        file: path.relative(root, file),
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      });
      return;
    }
    if (fn === 'use' && node.arguments.length >= 2) {
      const prefix = literal(node.arguments[0]);
      if (prefix === null) return;
      for (const arg of node.arguments.slice(1)) {
        const target = imports[arg.getText(source)];
        if (target) {
          const nextPrefix = `${basePrefix}/${prefix}`.replace(/\/{2,}/g, '/').replace(/\/$/, '');
          collectRoutes(target, nextPrefix, routes, visited);
        }
      }
    }
  });
}

function routeManifest() {
  const routes = [];
  const visited = new Set();
  collectRoutes(path.join(root, 'src/app.ts'), '/', routes, visited);
  collectRoutes(path.join(root, 'src/routes/public.ts'), '/public', routes, visited);
  collectRoutes(path.join(root, 'src/routes/health.ts'), '/api/health', routes, visited);
  collectRoutes(path.join(root, 'src/routes/index.ts'), '/api', routes, visited);
  const v1Entry = path.join(root, 'src/v1/index.ts');
  if (fs.existsSync(v1Entry)) {
    collectRoutes(v1Entry, '/api/v1', routes, visited);
  }
  return routes;
}
module.exports = { routeManifest };
if (require.main === module) process.stdout.write(JSON.stringify(routeManifest(), null, 2) + '\n');
