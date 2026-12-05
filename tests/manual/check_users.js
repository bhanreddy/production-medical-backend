const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const postgres = require('postgres');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
const sql = postgres(process.env.DATABASE_URL);

async function main() {
  const users = await sql`SELECT id, email, clinic_id FROM users`;
  console.log('Users:', users);
  process.exit(0);
}
main().catch(console.error);
