if (!process.env.TEST_BEARER_TOKEN) throw new Error('TEST_BEARER_TOKEN env var is required');
const axios = require('axios');
async function test() {
  try {
    const res = await axios.get('http://localhost:5001/api/reports/dashboard', {
      headers: {
        Authorization: `Bearer ${process.env.TEST_BEARER_TOKEN || ''}`
      }
    });
    console.log(JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error('Error:', err.message, err.response?.data);
  }
}
test();
