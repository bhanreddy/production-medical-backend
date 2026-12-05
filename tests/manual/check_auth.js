const { decode } = require('jsonwebtoken');
const token = process.env.TEST_BEARER_TOKEN;
if (!token) throw new Error('TEST_BEARER_TOKEN env var is required');
console.log(decode(token));
