const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const postgres = require('postgres');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
const sql = postgres(process.env.DATABASE_URL);

async function main() {
  const clinicId = 'c1000000-0000-0000-0000-000000000001';
  const weekAgo = new Date();
  weekAgo.setDate(weekAgo.getDate() - 7);
  const weekStr = weekAgo.toISOString();

  console.log('weekStr:', weekStr);
  const salesWeek = await sql.unsafe(
    `SELECT net_amount, created_at FROM sales WHERE clinic_id = $1 AND deleted_at IS NULL AND is_return=false AND created_at>=$2`,
    [clinicId, weekStr]
  );
  console.log('salesWeek:', salesWeek);
  process.exit(0);
}
main().catch(console.error);
