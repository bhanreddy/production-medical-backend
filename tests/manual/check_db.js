const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const postgres = require('postgres');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
const sql = postgres(process.env.DATABASE_URL);

async function main() {
  const meds = await sql`SELECT id, name, is_active, deleted_at FROM medicines LIMIT 5`;
  console.log('Meds:', meds);
  process.exit(0);
}
main().catch(console.error);
