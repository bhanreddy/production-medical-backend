const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const OUT_FILE = path.join(ROOT, 'docs', 'openapi.json');

function readSource(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  return ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true);
}

function getPropString(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function resolveImportMap(sourceFile, dir) {
  const map = new Map();
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    const modSpec = getPropString(stmt.moduleSpecifier);
    if (!modSpec || !modSpec.startsWith('.')) continue;
    const absBase = path.resolve(dir, modSpec);
    const resolved = fs.existsSync(absBase + '.ts')
      ? absBase + '.ts'
      : fs.existsSync(path.join(absBase, 'index.ts'))
        ? path.join(absBase, 'index.ts')
        : null;
    if (!resolved) continue;

    if (stmt.importClause.name) {
      map.set(stmt.importClause.name.text, resolved);
    }
    if (stmt.importClause.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
      for (const spec of stmt.importClause.namedBindings.elements) {
        map.set(spec.name.text, resolved);
      }
    }
  }
  return map;
}

function joinPaths(prefix, subPath) {
  const cleanPrefix = prefix === '/' ? '' : prefix.replace(/\/+$/, '');
  const cleanSub = subPath === '/' ? '' : subPath.startsWith('/') ? subPath : `/${subPath}`;
  const full = `${cleanPrefix}${cleanSub}` || '/';
  return full.replace(/\/+/g, '/');
}

function toOpenApiPath(expressPath) {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function extractPathParams(openApiPath) {
  const params = [];
  const seen = new Set();
  for (const m of openApiPath.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
    const name = m[1];
    if (seen.has(name)) continue;
    seen.add(name);
    const isUuid = /id$/i.test(name);
    params.push({
      name,
      in: 'path',
      required: true,
      schema: isUuid ? { type: 'string', format: 'uuid' } : { type: 'string' },
    });
  }
  return params;
}

function parseRouterFile(filePath, mountPrefix, tagOverride) {
  const sf = readSource(filePath);
  const code = sf.getFullText();
  const hasRouterAuth = /\b(?:router|[A-Za-z0-9_]+Router)\.use\([^)]*\brequireAuth\b/.test(code);
  const endpoints = [];

  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const method = node.expression.name.text.toLowerCase();
      if (['get', 'post', 'put', 'patch', 'delete'].includes(method)) {
        const arg0 = node.arguments[0];
        const subPath = getPropString(arg0);
        if (subPath !== null && subPath.startsWith('/')) {
          const fullExpress = joinPaths(mountPrefix, subPath);
          const openApiPath = toOpenApiPath(fullExpress);
          const argsText = node.arguments
            .slice(1, -1)
            .map((a) => a.getText(sf))
            .join(' ');
          const requiresAuth =
            hasRouterAuth ||
            /\b(requireAuth|authenticateJWT|requireV1Headers|syncPushRole)\b/.test(argsText) ||
            mountPrefix.startsWith('/api/v1/sync') ||
            mountPrefix.startsWith('/api/v1/seed') ||
            mountPrefix.startsWith('/api/v1/invoice');

          const isPublicRoute =
            fullExpress.startsWith('/public') ||
            fullExpress.startsWith('/api/health') ||
            fullExpress === '/api/v1/health' ||
            fullExpress === '/api/auth/login' ||
            fullExpress === '/api/auth/register' ||
            fullExpress === '/api/auth/refresh' ||
            fullExpress === '/api/subscriptions/webhook' ||
            fullExpress === '/api/orders/:id/tracking';

          const cleanSegs = fullExpress.replace(/^\/api(?:\/v1)?\//, '').split('/').filter(Boolean);
          const tag = tagOverride || cleanSegs[0] || 'system';

          endpoints.push({
            path: openApiPath,
            method,
            tag,
            secured: requiresAuth && !isPublicRoute,
            summary: `${method.toUpperCase()} ${openApiPath}`,
            argsText,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return endpoints;
}

function collectMountedRouters(entryFile, basePrefix) {
  const sf = readSource(entryFile);
  const imports = resolveImportMap(sf, path.dirname(entryFile));
  const mounts = [];

  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'use' &&
      node.arguments.length >= 2
    ) {
      const firstArg = getPropString(node.arguments[0]);
      if (firstArg !== null && firstArg.startsWith('/')) {
        for (const arg of node.arguments.slice(1)) {
          if (ts.isIdentifier(arg) && imports.has(arg.text)) {
            mounts.push({
              prefix: joinPaths(basePrefix, firstArg),
              file: imports.get(arg.text),
              name: arg.text,
            });
          }
        }
      } else if (node.arguments.length === 1 && ts.isIdentifier(node.arguments[0])) {
        const idName = node.arguments[0].text;
        if (imports.has(idName)) {
          mounts.push({ prefix: basePrefix, file: imports.get(idName), name: idName });
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return mounts;
}

function buildSpec() {
  const allEndpoints = [];

  // Root /app endpoints
  allEndpoints.push(...parseRouterFile(path.join(SRC, 'app.ts'), '/', 'system'));

  // Public & Health endpoints
  const publicMounts = [
    { prefix: '/public', file: path.join(SRC, 'routes', 'public.ts'), name: 'publicRouter' },
    { prefix: '/api/health', file: path.join(SRC, 'routes', 'health.ts'), name: 'healthRouter' },
  ];
  for (const m of publicMounts) {
    if (fs.existsSync(m.file)) {
      allEndpoints.push(...parseRouterFile(m.file, m.prefix));
    }
  }

  // /api routes from src/routes/index.ts
  const apiMounts = collectMountedRouters(path.join(SRC, 'routes', 'index.ts'), '/api');
  const seenMount = new Set();
  for (const m of apiMounts) {
    const key = `${m.prefix}:${m.file}`;
    if (seenMount.has(key)) continue;
    seenMount.add(key);
    allEndpoints.push(...parseRouterFile(m.file, m.prefix));
  }

  // /api/v1 routes from src/v1/index.ts
  const v1Mounts = collectMountedRouters(path.join(SRC, 'v1', 'index.ts'), '/api/v1');
  for (const m of v1Mounts) {
    const key = `${m.prefix}:${m.file}`;
    if (seenMount.has(key)) continue;
    seenMount.add(key);
    allEndpoints.push(...parseRouterFile(m.file, m.prefix, 'v1-offline-sync'));
  }

  // Deduplicate by (path, method) preferring authenticated/richer definition
  const paths = {};
  const tagSet = new Set();

  for (const ep of allEndpoints) {
    if (!paths[ep.path]) paths[ep.path] = {};
    if (paths[ep.path][ep.method]) continue;

    tagSet.add(ep.tag);
    const params = extractPathParams(ep.path);
    const op = {
      tags: [ep.tag],
      summary: ep.summary,
      operationId: `${ep.method}_${ep.path.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
      ...(params.length ? { parameters: params } : {}),
      ...(ep.secured ? { security: [{ BearerAuth: [] }] } : {}),
      ...(['post', 'put', 'patch'].includes(ep.method)
        ? {
            requestBody: {
              required: false,
              content: {
                'application/json': {
                  schema: { type: 'object', additionalProperties: true },
                },
              },
            },
          }
        : {}),
      responses: {
        '200': { description: 'Success' },
        ...(ep.secured ? { '401': { description: 'Unauthorized' }, '403': { description: 'Forbidden' } } : {}),
      },
    };
    paths[ep.path][ep.method] = op;
  }

  // Sort path keys deterministically
  const sortedPaths = {};
  for (const p of Object.keys(paths).sort()) {
    sortedPaths[p] = paths[p];
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Nexsyrus Medical POS Backend API',
      version: '1.0.0',
      description: 'Multi-tenant Pharmacy POS, Inventory, Procurement, Prescription, OMS, and Offline Sync API.',
    },
    servers: [
      { url: 'http://localhost:5001', description: 'Local development server' },
    ],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
    tags: Array.from(tagSet).sort().map((name) => ({ name })),
    paths: sortedPaths,
  };
}

function main() {
  const isCheck = process.argv.includes('--check');
  const spec = buildSpec();
  const formatted = JSON.stringify(spec, null, 2) + '\n';

  if (isCheck) {
    if (!fs.existsSync(OUT_FILE)) {
      console.error(`Missing OpenAPI file: ${OUT_FILE}`);
      process.exit(1);
    }
    const existing = fs.readFileSync(OUT_FILE, 'utf8').replace(/\r\n/g, '\n');
    if (existing !== formatted) {
      console.error('OpenAPI spec is out of sync with mounted Express routes. Run: node scripts/generate-openapi.cjs');
      process.exit(1);
    }
    console.log(`OpenAPI spec verified in sync (${Object.keys(spec.paths).length} paths).`);
    return;
  }

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, formatted, 'utf8');
  console.log(`Generated ${OUT_FILE} with ${Object.keys(spec.paths).length} unique paths across ${spec.tags.length} tags.`);
}

main();
