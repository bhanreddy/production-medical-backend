const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const postgres = require('postgres');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
const sql = postgres(process.env.DATABASE_URL);

async function main() {
  const sales = await sql`SELECT id, clinic_id, invoice_number, is_return, deleted_at, created_at FROM sales LIMIT 5`;
  console.log('Sales:', sales);
  process.exit(0);
}
main().catch(console.error);
