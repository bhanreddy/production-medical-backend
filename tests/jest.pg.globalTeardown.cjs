module.exports = async function globalTeardown() {
  const instance = globalThis.__EPHEMERAL_PG_QA__;
  if (instance) {
    await instance.stop();
    globalThis.__EPHEMERAL_PG_QA__ = undefined;
  }
};
