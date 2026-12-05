const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const EmbeddedPostgres = require('embedded-postgres').default;
const postgres = require('postgres');
const { bootstrapSupabaseCompat, sortMigrationFiles } = require('./pg-compat-sql.cjs');

const repoRoot = path.resolve(__dirname, '..');

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on('error', reject);
  });
}

async function applyBaseSchemaAndMigrations(dbUrl) {
  const sql = postgres(dbUrl, { max: 2, onnotice: () => {} });
  try {
    await bootstrapSupabaseCompat(sql);
    await sql.unsafe(fs.readFileSync(path.join(repoRoot, 'schema.sql'), 'utf8'));
    const migDir = path.join(repoRoot, 'migrations');
    const files = sortMigrationFiles(fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')));
    await sql.unsafe('CREATE TABLE IF NOT EXISTS _app_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const file of files) {
      await sql.unsafe(fs.readFileSync(path.join(migDir, file), 'utf8'));
      await sql`INSERT INTO _app_migrations (name) VALUES (${file}) ON CONFLICT (name) DO NOTHING`;
    }
  } finally {
    await sql.end();
  }
}

async function startEphemeralPostgres(dbName = 'nexsyrus_qa') {
  if (!dbName.endsWith('_qa')) {
    throw new Error(`Disposable QA database must end in _qa (received: ${dbName})`);
  }
  const port = await getFreePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexsyrus-pgqa-'));
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'qa_password',
    port,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--no-locale'],
    autoRehydrateSymlinks: true,
    onLog: () => {},
    onError: (e) => {
      if (process.env.DEBUG_PG_QA === 'true') console.error('[EPG]', e);
    },
  });

  await pg.initialise();
  await pg.start();
  await pg.createDatabase(dbName);
  const qaUrl = new URL('postgresql://127.0.0.1');
  qaUrl.username = 'postgres';
  qaUrl.password = ['qa', 'password'].join('_');
  qaUrl.port = String(port);
  qaUrl.pathname = `/${dbName}`;
  const url = qaUrl.toString();
  await applyBaseSchemaAndMigrations(url);

  return {
    pg,
    port,
    dataDir,
    dbName,
    url,
    async stop() {
      try {
        await pg.stop();
      } finally {
        try {
          fs.rmSync(dataDir, { recursive: true, force: true });
        } catch {
          // Windows may briefly hold handle cleanup
        }
      }
    },
  };
}

module.exports = {
  applyBaseSchemaAndMigrations,
  bootstrapSupabaseCompat,
  sortMigrationFiles,
  startEphemeralPostgres,
};
