const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { startEphemeralPostgres } = require('./pg-qa-bootstrap.cjs');

async function main() {
  let instance = null;
  let testDbUrl = process.env.TEST_DATABASE_URL;
  if (!testDbUrl) {
    instance = await startEphemeralPostgres('durability_qa');
    testDbUrl = instance.url;
  } else {
    const url = new URL(testDbUrl);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !url.pathname.endsWith('_qa')) {
      throw new Error('TEST_DATABASE_URL must point to a disposable local *_qa database');
    }
  }

  try {
    const result = spawnSync(
      process.execPath,
      [path.join(__dirname, '..', 'tests', 'scripts', 'test-durable-runtime.cjs')],
      {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, TEST_DATABASE_URL: testDbUrl },
        stdio: 'inherit',
      },
    );
    process.exitCode = result.status ?? 1;
  } finally {
    if (instance) await instance.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
