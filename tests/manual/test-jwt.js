const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const secret = process.env.SUPABASE_JWT_SECRET;
console.log('Secret configured:', Boolean(secret));
console.log('Valid Secret Format:', Boolean(secret && secret.length > 20));
