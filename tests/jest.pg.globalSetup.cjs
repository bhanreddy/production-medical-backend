const { startEphemeralPostgres } = require('../scripts/pg-qa-bootstrap.cjs');

module.exports = async function globalSetup() {
  if (process.env.SKIP_PG_QA === 'true') return;

  if (process.env.TEST_DATABASE_URL) {
    const parsed = new URL(process.env.TEST_DATABASE_URL);
    if (!['127.0.0.1', 'localhost'].includes(parsed.hostname) || !parsed.pathname.endsWith('_qa')) {
      throw new Error('TEST_DATABASE_URL must point to a disposable local *_qa database');
    }
    return;
  }

  const instance = await startEphemeralPostgres('nexsyrus_qa');
  process.env.TEST_DATABASE_URL = instance.url;
  globalThis.__EPHEMERAL_PG_QA__ = instance;
};
