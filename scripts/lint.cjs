const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const FROZEN_SUPERADMIN = new Set([
  path.join('src', 'routes', 'admin.ts'),
  path.join('src', 'routes', 'medicalSuperadmin.ts'),
  path.join('src', 'middleware', 'verifySuperAdminSchool.ts'),
]);

function walkTs(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function main() {
  const nodeExec = process.execPath;
  const tscBin = require.resolve('typescript/bin/tsc');

  console.log('[lint] Checking TypeScript compilation (src + tests)...');
  execFileSync(nodeExec, [tscBin, '--noEmit'], { cwd: ROOT, stdio: 'inherit' });
  execFileSync(nodeExec, [tscBin, '-p', path.join(ROOT, 'tests', 'tsconfig.json'), '--noEmit'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  console.log('[lint] Checking OpenAPI spec synchronization...');
  execFileSync(nodeExec, [path.join(ROOT, 'scripts', 'generate-openapi.cjs'), '--check'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  console.log('[lint] Checking unique numeric migration prefixes...');
  const migrations = fs
    .readdirSync(path.join(ROOT, 'migrations'))
    .filter((f) => f.endsWith('.sql') && !f.startsWith('v1_') && /^\d+_/.test(f));
  const seenPrefixes = new Set();
  for (const file of migrations) {
    const prefix = file.split('_')[0];
    if (seenPrefixes.has(prefix)) {
      throw new Error(`Duplicate numeric migration prefix: ${file}`);
    }
    seenPrefixes.add(prefix);
  }

  console.log('[lint] Checking runtime logging and secret hygiene...');
  const consoleViolations = [];
  const secretViolations = [];
  const secretRegex = new RegExp(
    [
      ['SUPABASE_SERVICE_ROLE_KEY', '\\s*=\\s*', 'eyJ'].join(''),
      'postgres(?:ql)?(?:\\+ssl)?:\\/\\/[^/\\s:@]+:[^@\\s]+@',
      ['xox', '[baprs]-'].join(''),
      ['sk', '-ant-'].join(''),
    ].join('|'),
  );

  for (const dir of [path.join(ROOT, 'src', 'routes'), path.join(ROOT, 'src', 'services'), path.join(ROOT, 'src', 'controllers')]) {
    for (const file of walkTs(dir)) {
      const rel = path.relative(ROOT, file);
      if (FROZEN_SUPERADMIN.has(rel)) continue;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (/^\s*\/\//.test(line)) return;
        if (/\bconsole\.(log|warn|error|info|debug)\b/.test(line)) {
          consoleViolations.push(`${rel}:${idx + 1}`);
        }
        if (secretRegex.test(line)) {
          secretViolations.push(`${rel}:${idx + 1}`);
        }
      });
    }
  }

  if (consoleViolations.length > 0) {
    throw new Error(`Direct console.* calls in runtime code (use structured logger): ${consoleViolations.join(', ')}`);
  }
  if (secretViolations.length > 0) {
    throw new Error(`Potential hardcoded secret literals detected: ${secretViolations.join(', ')}`);
  }

  console.log(`[lint] Passed cleanly (${migrations.length} migrations, 0 console.* violations, 0 hardcoded secrets).`);
}

main();
