const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const BOOLEAN_COLUMNS = new Set<string>([
  'active',
  'allow_partial_receipt',
  'auto_approve_routine_transfers',
  'auto_close_on_exact_receipt',
  'auto_generate_debit_note',
  'click_collect_enabled',
  'cold_chain_required',
  'cold_storage_supported',
  'customer_confirmed',
  'delivery_enabled',
  'doctor_confirmed',
  'enforce_maker_checker',
  'exclude_discounted_items',
  'exclude_taxes_from_earn',
  'fulfilment_enabled',
  'home_delivery_enabled',
  'is_active',
  'is_best_offer_eligible',
  'is_blind_count',
  'is_cold_chain',
  'is_default',
  'is_disposed',
  'is_double_count',
  'is_exception',
  'is_excluded',
  'is_interstate',
  'is_offline_sync',
  'is_ordered',
  'is_parked',
  'is_picked',
  'is_preferred',
  'is_prescription_required',
  'is_primary',
  'is_recalled',
  'is_return',
  'is_schedule_h1',
  'is_sent',
  'is_stackable',
  'pharmacist_verified',
  'prescription_required',
  'price_includes_tax',
  'require_fefo_allocation',
  'require_pack_verification',
  'substitution_allowed',
  'tax_variance_exact',
  'tolerance_applied',
]);

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function normalizePgValueForCol(col: string, value: unknown): unknown {
  if (value === undefined) return null;
  if (BOOLEAN_COLUMNS.has(col.toLowerCase())) {
    if (value === 1 || value === '1' || value === true || value === 'true') return true;
    if (value === 0 || value === '0' || value === false || value === 'false') return false;
  }
  return value;
}

function replaceTwoArgFunc(sqlStr: string, sqliteFn: string, pgFn: string): string {
  const re = new RegExp(`\\b${sqliteFn}\\s*\\(`, 'gi');
  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(sqlStr)) !== null) {
    const start = match.index;
    const openParen = start + match[0].length - 1;
    let depth = 1;
    let commaCount = 0;
    let inSingle = false;
    let i = openParen + 1;

    while (i < sqlStr.length && depth > 0) {
      const ch = sqlStr[i];
      if (ch === "'") {
        if (inSingle && sqlStr[i + 1] === "'") {
          i += 2;
          continue;
        }
        inSingle = !inSingle;
      } else if (!inSingle) {
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (ch === ',' && depth === 1) commaCount++;
      }
      i++;
    }

    if (depth === 0 && commaCount >= 1) {
      result += sqlStr.slice(lastIndex, start) + `${pgFn}(`;
      lastIndex = openParen + 1;
    }
  }
  result += sqlStr.slice(lastIndex);
  return result;
}

/**
 * Replace `?` placeholders outside single-quoted SQL literals with `$1..$N`
 * and normalize SQLite-isms (`_deleted`, boolean `= 0/1`, 2-arg `MAX`/`MIN`, non-UUID `id = $n`).
 */
export function translateSqlForPostgres(
  rawSql: string,
  rawParams: unknown[] = [],
): { sql: string; params: any[] } {
  const params = rawParams.map((p) => (p === undefined ? null : p));

  let out = '';
  let paramIdx = 0;
  let inSingleQuote = false;
  for (let i = 0; i < rawSql.length; i++) {
    const ch = rawSql[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && rawSql[i + 1] === "'") {
        out += "'";
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }
    if (!inSingleQuote && ch === '?') {
      paramIdx++;
      out += `$${paramIdx}`;
    } else {
      out += ch;
    }
  }

  out = out
    .replace(
      /\(\s*(?:(?<![a-z0-9_])[a-z_][a-z0-9_]*\.)?\b_deleted\s*=\s*0\s+OR\s+(?:(?<![a-z0-9_])[a-z_][a-z0-9_]*\.)?\b_deleted\s+IS\s+NULL\s*\)/gi,
      (m) => {
        const alias = m.match(/(?<![a-z0-9_])([a-z_][a-z0-9_]*\.)_deleted/i)?.[1] || '';
        return `${alias}deleted_at IS NULL`;
      },
    )
    .replace(
      /(?:(?<![a-z0-9_])([a-z_][a-z0-9_]*\.))?\b_deleted\s*=\s*0\b/gi,
      (_m, alias = '') => `${alias}deleted_at IS NULL`,
    )
    .replace(
      /(?:(?<![a-z0-9_])([a-z_][a-z0-9_]*\.))?\b_deleted\s*=\s*1\b/gi,
      (_m, alias = '') => `${alias}deleted_at IS NOT NULL`,
    )
    .replace(
      /(?:(?<![a-z0-9_])([a-z_][a-z0-9_]*\.))?\b_deleted\s*!=\s*1\b/gi,
      (_m, alias = '') => `${alias}deleted_at IS NULL`,
    )
    .replace(/\bdatetime\(\s*'now'\s*\)/gi, 'now()');

  const boolPattern = Array.from(BOOLEAN_COLUMNS).join('|');
  const eqBoolRe = new RegExp(`\\b((?:[a-z_][a-z0-9_]*\\.)?(?:${boolPattern}))\\s*=\\s*([01])\\b`, 'gi');
  out = out.replace(eqBoolRe, (_m, col, bit) => `${col} = ${bit === '1' ? 'true' : 'false'}`);

  const neqBoolRe = new RegExp(`\\b((?:[a-z_][a-z0-9_]*\\.)?(?:${boolPattern}))\\s*(?:!=|<>)\\s*([01])\\b`, 'gi');
  out = out.replace(neqBoolRe, (_m, col, bit) => `${col} IS DISTINCT FROM ${bit === '1' ? 'true' : 'false'}`);

  const coalBoolRe = new RegExp(`COALESCE\\(\\s*((?:[a-z_][a-z0-9_]*\\.)?(?:${boolPattern}))\\s*,\\s*([01])\\s*\\)`, 'gi');
  out = out.replace(coalBoolRe, (_m, col, bit) => `COALESCE(${col}, ${bit === '1' ? 'true' : 'false'})`);

  out = replaceTwoArgFunc(out, 'MAX', 'GREATEST');
  out = replaceTwoArgFunc(out, 'MIN', 'LEAST');

  out = out.replace(/(?<![a-z0-9_])((?:[a-z_][a-z0-9_]*\.)?)id\s*(=|!=)\s*\$(\d+)/gi, (full, alias, op, numStr, offset, src) => {
    const before = src.slice(Math.max(0, offset - 12), offset);
    if (/\bSET\s+$/i.test(before)) return full;
    const idx = Number(numStr) - 1;
    const val = params[idx];
    if (typeof val === 'string' && !isUuid(val)) {
      return `${alias}id::text ${op} $${numStr}`;
    }
    return full;
  });

  out = out.replace(
    /\b([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\s*=\s*([a-z_][a-z0-9_]*\._local_id)\b/gi,
    (full, lhs, rhs) => (lhs.toLowerCase().endsWith('._local_id') ? full : `${lhs}::text = ${rhs}`),
  );
  out = out.replace(
    /\b([a-z_][a-z0-9_]*\._local_id)\s*=\s*([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)(?!::)/gi,
    (full, lhs, rhs) => (rhs.toLowerCase().endsWith('._local_id') ? full : `${lhs} = ${rhs}::text`),
  );

  return { sql: out, params };
}

export function translateSqlForSqlite(sqlText: string): string {
  return sqlText
    .replace(/\bFOR\s+UPDATE(?:\s+(?:SKIP\s+LOCKED|NOWAIT))?\b/gi, '')
    .replace(/\bGREATEST\s*\(/gi, 'MAX(')
    .replace(/\bLEAST\s*\(/gi, 'MIN(');
}
