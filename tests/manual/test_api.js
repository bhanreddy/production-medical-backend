if (!process.env.TEST_BEARER_TOKEN) throw new Error('TEST_BEARER_TOKEN env var is required');
const axios = require('axios');
async function test() {
  try {
    const res = await axios.get('http://localhost:5001/api/inventory/medicines', {
      headers: {
        Authorization: `Bearer ${process.env.TEST_BEARER_TOKEN || ''}`
      }
    });
    console.log('Status:', res.status);
    console.log('Data typeof:', typeof res.data);
    console.log('Data keys:', Object.keys(res.data));
    console.log('IsArray(res.data.data):', Array.isArray(res.data.data));
    console.log('Data length:', res.data.data?.length);
  } catch (err) {
    console.error('Error:', err.message, err.response?.data);
  }
}
test();
