const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const postgres = require('postgres');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
const sql = postgres(process.env.DATABASE_URL);

async function main() {
  const cols = await sql`
    SELECT column_name, column_default, is_nullable
    FROM information_schema.columns
    WHERE table_name = 'sales' AND column_name = 'is_return'
  `;
  console.log(cols);
  process.exit(0);
}
main().catch(console.error);
