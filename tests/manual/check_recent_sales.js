const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const postgres = require('postgres');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
const sql = postgres(process.env.DATABASE_URL);

async function main() {
  const clinicId = 'c1000000-0000-0000-0000-000000000001';
  const recentSalesRaw = await sql.unsafe(
    `SELECT s.id, s.invoice_number, s.net_amount, s.created_at, c.name as customer_name
     FROM sales s
     LEFT JOIN customers c ON s.customer_id = c.id
     WHERE s.clinic_id = $1 AND s.deleted_at IS NULL AND s.is_return = false
     ORDER BY s.created_at DESC
     LIMIT 10`,
    [clinicId]
  );
  console.log('recentSalesRaw:', recentSalesRaw);
  process.exit(0);
}
main().catch(console.error);
