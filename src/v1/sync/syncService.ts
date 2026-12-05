import { v4 as uuidv4 } from 'uuid';
import { supabaseAdmin } from '../../config/supabase';
import { generateInvoiceNumber } from '../../services/invoiceNumber';
import { cloudDocumentNumber } from '../../services/cloudDocumentNumber';
import { createSaleSchema } from '../../schemas/sale.schema';
import { publishSyncEvent } from '../redisOptional';
import {
  dbExecute,
  dbMutate,
  dbQueryOne,
  isPostgresActive,
  withDbTransaction,
} from '../../lib/repo';
import { Money } from '../../lib/money';
import { InventoryPositionService } from '../../services/inventoryPosition';

async function recordSyncConflict(params: {
  clinicId: string;
  deviceId: string;
  tableName: string;
  recordId: string;
  localData: Record<string, unknown>;
  remoteData: Record<string, unknown>;
}): Promise<void> {
  if (isPostgresActive() && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.recordId)) {
    try {
      await dbExecute(
        `INSERT INTO sync_conflicts (clinic_id, device_id, table_name, record_id, local_data, remote_data, conflict_type, resolution)
         VALUES (?, ?, ?, ?::uuid, ?::jsonb, ?::jsonb, 'VERSION_MISMATCH', 'MANUAL_PENDING')`,
        [
          params.clinicId,
          params.deviceId,
          params.tableName,
          params.recordId,
          JSON.stringify(params.localData),
          JSON.stringify(params.remoteData),
        ]
      );
      return;
    } catch {
      // Fallback to PostgREST below if repo insert is unavailable
    }
  }
  try {
    await supabaseAdmin.from('sync_conflicts').insert({
      clinic_id: params.clinicId,
      device_id: params.deviceId,
      table_name: params.tableName,
      record_id: params.recordId,
      local_data: params.localData,
      remote_data: params.remoteData,
      conflict_type: 'VERSION_MISMATCH',
      resolution: 'MANUAL_PENDING',
    });
  } catch {
    // Non-fatal if sync_conflicts table or remote RPC is unavailable
  }
}

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
}

function parseSince(since: string): string {
  if (!since || since === 'never') return new Date(0).toISOString();
  const d = new Date(since);
  if (Number.isNaN(d.getTime())) return new Date(0).toISOString();
  return d.toISOString();
}

export async function startSyncSession(
  clinicId: string,
  deviceId: string,
  lastSyncAt: string | undefined,
  clientVersion: string
) {
  const serverTime = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from('sync_sessions')
    .insert({
      clinic_id: clinicId,
      device_id: deviceId,
      direction: 'BOTH',
      status: 'IN_PROGRESS',
      client_last_sync_at: lastSyncAt && lastSyncAt !== 'never' ? lastSyncAt : null,
      server_sync_cursor: serverTime,
    })
    .select('id')
    .single();
  if (error) throw error;

  const { data: cursorRow } = await supabaseAdmin
    .from('device_sync_cursors')
    .select('cursor_ts')
    .eq('clinic_id', clinicId)
    .eq('device_id', deviceId)
    .maybeSingle();

  await publishSyncEvent(clinicId, 'session_start', { deviceId, clientVersion });

  return {
    sessionId: data.id,
    serverTime,
    syncCursor: cursorRow?.cursor_ts || serverTime,
  };
}

export async function completeSyncSession(
  sessionId: string,
  clinicId: string,
  body: { recordsPushed: number; recordsPulled: number; conflicts?: number }
) {
  const nextSyncAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const { error } = await supabaseAdmin
    .from('sync_sessions')
    .update({
      completed_at: new Date().toISOString(),
      status: 'COMPLETED',
      records_pushed: body.recordsPushed,
      records_pulled: body.recordsPulled,
      conflicts_detected: body.conflicts ?? 0,
    })
    .eq('id', sessionId)
    .eq('clinic_id', clinicId);
  if (error) throw error;
  return { ok: true as const, nextSyncAt };
}

export async function getSyncStatus(clinicId: string, deviceId: string) {
  const { data: cur } = await supabaseAdmin
    .from('device_sync_cursors')
    .select('cursor_ts')
    .eq('clinic_id', clinicId)
    .eq('device_id', deviceId)
    .maybeSingle();
  const since = cur?.cursor_ts || new Date(0).toISOString();

  const tables = ['medicines', 'customers', 'suppliers', 'sales', 'purchases', 'expenses'] as const;
  let pending = 0;
  for (const t of tables) {
    const { count } = await supabaseAdmin
      .from(t === 'sales' ? 'sales' : t)
      .select('id', { count: 'exact', head: true })
      .eq('clinic_id', clinicId)
      .gt('updated_at', since);
    pending += count || 0;
  }

  return {
    serverTime: new Date().toISOString(),
    lastSyncAt: since,
    pendingChanges: pending,
    serverVersion: 1,
  };
}

type PushRecord = {
  table: string;
  localId: string;
  remoteId: string | null;
  operation: 'CREATE' | 'UPDATE' | 'DELETE';
  version: number;
  payload: Record<string, unknown>;
};

export async function applyPushRecord(
  clinicId: string,
  deviceId: string,
  rec: PushRecord
): Promise<{
  localId: string;
  remoteId: string | null;
  status: 'ACCEPTED' | 'CONFLICT' | 'REJECTED';
  version: number;
  serverUpdatedAt: string;
  conflictData?: unknown;
  error?: string;
}> {
  const now = new Date().toISOString();
  const table = rec.table === 'invoices' ? 'sales' : rec.table;

  try {
    if (rec.table === 'customers') {
      return await pushCustomer(clinicId, deviceId, rec, now);
    }
    if (rec.table === 'suppliers') {
      return await pushSupplier(clinicId, deviceId, rec, now);
    }
    if (rec.table === 'medicines') {
      return await pushMedicine(clinicId, deviceId, rec, now);
    }
    if (rec.table === 'expenses') {
      return await pushExpense(clinicId, deviceId, rec, now);
    }
    if (rec.table === 'invoices') {
      return await pushInvoiceAsSale(clinicId, deviceId, rec, now);
    }
    return {
      localId: rec.localId,
      remoteId: rec.remoteId,
      status: 'REJECTED',
      version: rec.version,
      serverUpdatedAt: now,
      error: `Unsupported table: ${rec.table}`,
    };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      localId: rec.localId,
      remoteId: rec.remoteId,
      status: 'REJECTED',
      version: rec.version,
      serverUpdatedAt: now,
      error: msg,
    };
  }
}

async function pushCustomer(
  clinicId: string,
  deviceId: string,
  rec: PushRecord,
  now: string
) {
  if (rec.operation === 'DELETE') {
    if (!rec.remoteId || !isUuid(rec.remoteId)) {
      return { localId: rec.localId, remoteId: null, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'DELETE requires remoteId' };
    }
    const { data: row } = await supabaseAdmin.from('customers').select('id,sync_version').eq('id', rec.remoteId).eq('clinic_id', clinicId).single();
    if (!row) return { localId: rec.localId, remoteId: rec.remoteId, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'Not found' };
    if (row.sync_version !== rec.version) {
      await recordSyncConflict({ clinicId, deviceId, tableName: 'customers', recordId: row.id, localData: rec.payload, remoteData: row });
      return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: row.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: row.sync_version } };
    }
    const { data: upd, error } = await supabaseAdmin
      .from('customers')
      .update({
        deleted_at: now,
        updated_at: now,
        last_writer_device_id: deviceId,
        sync_version: Number(row.sync_version || 1) + 1,
      })
      .eq('id', rec.remoteId)
      .eq('clinic_id', clinicId)
      .eq('sync_version', rec.version)
      .select('id,sync_version,updated_at')
      .maybeSingle();
    if (error) throw error;
    if (!upd) {
      return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: row.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: row.sync_version } };
    }
    return { localId: rec.localId, remoteId: upd.id, status: 'ACCEPTED' as const, version: upd.sync_version, serverUpdatedAt: upd.updated_at };
  }

  const base = {
    clinic_id: clinicId,
    name: String(rec.payload.name ?? ''),
    phone: rec.payload.phone != null ? String(rec.payload.phone) : null,
    email: rec.payload.email != null ? String(rec.payload.email) : null,
    address: rec.payload.address != null ? String(rec.payload.address) : null,
    outstanding_balance: Number(rec.payload.outstandingBalance ?? rec.payload.outstanding_balance ?? 0),
    total_purchases: Number(rec.payload.totalPurchases ?? rec.payload.total_purchases ?? 0),
    updated_at: now,
    last_writer_device_id: deviceId,
  };

  if (rec.operation === 'CREATE' || !rec.remoteId) {
    if (rec.localId) {
      const { data: existingLocal } = await supabaseAdmin
        .from('customers')
        .select('id,sync_version,updated_at')
        .eq('clinic_id', clinicId)
        .eq('_local_id', rec.localId)
        .maybeSingle();
      if (existingLocal) {
        return { localId: rec.localId, remoteId: existingLocal.id, status: 'ACCEPTED' as const, version: existingLocal.sync_version, serverUpdatedAt: existingLocal.updated_at };
      }
    }
    const { data, error } = await supabaseAdmin.from('customers').insert({ ...base, ...(rec.localId ? { _local_id: rec.localId } : {}) }).select('id,sync_version,updated_at').single();
    if (error) throw error;
    return { localId: rec.localId, remoteId: data.id, status: 'ACCEPTED' as const, version: data.sync_version, serverUpdatedAt: data.updated_at };
  }

  const { data: existing } = await supabaseAdmin.from('customers').select('sync_version').eq('id', rec.remoteId).eq('clinic_id', clinicId).single();
  if (!existing) return { localId: rec.localId, remoteId: rec.remoteId, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'Not found' };
  if (existing.sync_version !== rec.version) {
    await recordSyncConflict({ clinicId, deviceId, tableName: 'customers', recordId: rec.remoteId, localData: rec.payload, remoteData: existing });
    return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: existing.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: existing.sync_version } };
  }
  const { data, error } = await supabaseAdmin
    .from('customers')
    .update({ ...base, sync_version: Number(existing.sync_version || 1) + 1 })
    .eq('id', rec.remoteId)
    .eq('clinic_id', clinicId)
    .eq('sync_version', rec.version)
    .select('id,sync_version,updated_at')
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: existing.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: existing.sync_version } };
  }
  return { localId: rec.localId, remoteId: data.id, status: 'ACCEPTED' as const, version: data.sync_version, serverUpdatedAt: data.updated_at };
}

async function pushSupplier(clinicId: string, deviceId: string, rec: PushRecord, now: string) {
  if (rec.operation === 'DELETE') {
    if (!rec.remoteId || !isUuid(rec.remoteId)) {
      return { localId: rec.localId, remoteId: null, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'DELETE requires remoteId' };
    }
    const { data: row } = await supabaseAdmin.from('suppliers').select('sync_version').eq('id', rec.remoteId).eq('clinic_id', clinicId).single();
    if (!row) return { localId: rec.localId, remoteId: rec.remoteId, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'Not found' };
    if (row.sync_version !== rec.version) {
      await recordSyncConflict({ clinicId, deviceId, tableName: 'suppliers', recordId: rec.remoteId, localData: rec.payload, remoteData: row });
      return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: row.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: row.sync_version } };
    }
    const { data: upd, error } = await supabaseAdmin
      .from('suppliers')
      .update({
        deleted_at: now,
        updated_at: now,
        last_writer_device_id: deviceId,
        sync_version: Number(row.sync_version || 1) + 1,
      })
      .eq('id', rec.remoteId)
      .eq('clinic_id', clinicId)
      .eq('sync_version', rec.version)
      .select('id,sync_version,updated_at')
      .maybeSingle();
    if (error) throw error;
    if (!upd) {
      return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: row.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: row.sync_version } };
    }
    return { localId: rec.localId, remoteId: upd.id, status: 'ACCEPTED' as const, version: upd.sync_version, serverUpdatedAt: upd.updated_at };
  }

  const base = {
    clinic_id: clinicId,
    name: String(rec.payload.name ?? ''),
    phone: rec.payload.phone != null ? String(rec.payload.phone) : null,
    email: rec.payload.email != null ? String(rec.payload.email) : null,
    address: rec.payload.address != null ? String(rec.payload.address) : null,
    gstin: rec.payload.gstin != null ? String(rec.payload.gstin) : null,
    updated_at: now,
    last_writer_device_id: deviceId,
  };

  if (rec.operation === 'CREATE' || !rec.remoteId) {
    if (rec.localId) {
      const { data: existingLocal } = await supabaseAdmin
        .from('suppliers')
        .select('id,sync_version,updated_at')
        .eq('clinic_id', clinicId)
        .eq('_local_id', rec.localId)
        .maybeSingle();
      if (existingLocal) {
        return { localId: rec.localId, remoteId: existingLocal.id, status: 'ACCEPTED' as const, version: existingLocal.sync_version, serverUpdatedAt: existingLocal.updated_at };
      }
    }
    const { data, error } = await supabaseAdmin.from('suppliers').insert({ ...base, ...(rec.localId ? { _local_id: rec.localId } : {}) }).select('id,sync_version,updated_at').single();
    if (error) throw error;
    return { localId: rec.localId, remoteId: data.id, status: 'ACCEPTED' as const, version: data.sync_version, serverUpdatedAt: data.updated_at };
  }

  const { data: existing } = await supabaseAdmin.from('suppliers').select('sync_version').eq('id', rec.remoteId).eq('clinic_id', clinicId).single();
  if (!existing) return { localId: rec.localId, remoteId: rec.remoteId, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'Not found' };
  if (existing.sync_version !== rec.version) {
    await recordSyncConflict({ clinicId, deviceId, tableName: 'suppliers', recordId: rec.remoteId, localData: rec.payload, remoteData: existing });
    return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: existing.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: existing.sync_version } };
  }
  const { data, error } = await supabaseAdmin
    .from('suppliers')
    .update({ ...base, sync_version: Number(existing.sync_version || 1) + 1 })
    .eq('id', rec.remoteId)
    .eq('clinic_id', clinicId)
    .eq('sync_version', rec.version)
    .select('id,sync_version,updated_at')
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: existing.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: existing.sync_version } };
  }
  return { localId: rec.localId, remoteId: data.id, status: 'ACCEPTED' as const, version: data.sync_version, serverUpdatedAt: data.updated_at };
}

async function pushMedicine(clinicId: string, deviceId: string, rec: PushRecord, now: string) {
  const gstRaw = rec.payload.gst ?? rec.payload.gst_rate ?? 0;
  const gstNum = Number(gstRaw);
  const gst_rate = [0, 5, 12, 18].includes(gstNum) ? gstNum : 0;

  if (rec.operation === 'DELETE') {
    if (!rec.remoteId || !isUuid(rec.remoteId)) {
      return { localId: rec.localId, remoteId: null, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'DELETE requires remoteId' };
    }
    const { data: row } = await supabaseAdmin.from('medicines').select('sync_version').eq('id', rec.remoteId).eq('clinic_id', clinicId).single();
    if (!row) return { localId: rec.localId, remoteId: rec.remoteId, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'Not found' };
    if (row.sync_version !== rec.version) {
      await recordSyncConflict({ clinicId, deviceId, tableName: 'medicines', recordId: rec.remoteId, localData: rec.payload, remoteData: row });
      return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: row.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: row.sync_version } };
    }
    const { data: upd, error } = await supabaseAdmin
      .from('medicines')
      .update({
        deleted_at: now,
        updated_at: now,
        last_writer_device_id: deviceId,
        is_active: false,
        sync_version: Number(row.sync_version || 1) + 1,
      })
      .eq('id', rec.remoteId)
      .eq('clinic_id', clinicId)
      .eq('sync_version', rec.version)
      .select('id,sync_version,updated_at')
      .maybeSingle();
    if (error) throw error;
    if (!upd) {
      return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: row.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: row.sync_version } };
    }
    return { localId: rec.localId, remoteId: upd.id, status: 'ACCEPTED' as const, version: upd.sync_version, serverUpdatedAt: upd.updated_at };
  }

  const base = {
    clinic_id: clinicId,
    name: String(rec.payload.name ?? ''),
    generic_name:
      rec.payload.genericName != null
        ? String(rec.payload.genericName)
        : rec.payload.generic_name != null
          ? String(rec.payload.generic_name)
          : null,
    manufacturer: rec.payload.manufacturer != null ? String(rec.payload.manufacturer) : null,
    category: rec.payload.category != null ? String(rec.payload.category) : 'tablet',
    hsn_code: rec.payload.hsn != null ? String(rec.payload.hsn) : rec.payload.hsn_code != null ? String(rec.payload.hsn_code) : null,
    gst_rate,
    unit: rec.payload.unit != null ? String(rec.payload.unit) : 'strip',
    low_stock_threshold: Number(rec.payload.minStock ?? rec.payload.low_stock_threshold ?? 10),
    updated_at: now,
    last_writer_device_id: deviceId,
  };

  if (rec.operation === 'CREATE' || !rec.remoteId) {
    if (rec.localId) {
      const { data: existingLocal } = await supabaseAdmin
        .from('medicines')
        .select('id,sync_version,updated_at')
        .eq('clinic_id', clinicId)
        .eq('_local_id', rec.localId)
        .maybeSingle();
      if (existingLocal) {
        return { localId: rec.localId, remoteId: existingLocal.id, status: 'ACCEPTED' as const, version: existingLocal.sync_version, serverUpdatedAt: existingLocal.updated_at };
      }
    }
    const { data, error } = await supabaseAdmin.from('medicines').insert({ ...base, ...(rec.localId ? { _local_id: rec.localId } : {}) }).select('id,sync_version,updated_at').single();
    if (error) throw error;
    return { localId: rec.localId, remoteId: data.id, status: 'ACCEPTED' as const, version: data.sync_version, serverUpdatedAt: data.updated_at };
  }

  const { data: existing } = await supabaseAdmin.from('medicines').select('sync_version').eq('id', rec.remoteId).eq('clinic_id', clinicId).single();
  if (!existing) return { localId: rec.localId, remoteId: rec.remoteId, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'Not found' };
  if (existing.sync_version !== rec.version) {
    await recordSyncConflict({ clinicId, deviceId, tableName: 'medicines', recordId: rec.remoteId, localData: rec.payload, remoteData: existing });
    return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: existing.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: existing.sync_version } };
  }
  const { data, error } = await supabaseAdmin
    .from('medicines')
    .update({ ...base, sync_version: Number(existing.sync_version || 1) + 1 })
    .eq('id', rec.remoteId)
    .eq('clinic_id', clinicId)
    .eq('sync_version', rec.version)
    .select('id,sync_version,updated_at')
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: existing.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: existing.sync_version } };
  }
  return { localId: rec.localId, remoteId: data.id, status: 'ACCEPTED' as const, version: data.sync_version, serverUpdatedAt: data.updated_at };
}

const EXPENSE_CATS = ['rent', 'salary', 'utilities', 'supplies', 'maintenance', 'misc'] as const;

async function pushExpense(clinicId: string, deviceId: string, rec: PushRecord, now: string) {
  const catRaw = String(rec.payload.category ?? 'misc').toLowerCase();
  const category = EXPENSE_CATS.includes(catRaw as (typeof EXPENSE_CATS)[number]) ? catRaw : 'misc';

  if (rec.operation === 'DELETE') {
    if (!rec.remoteId || !isUuid(rec.remoteId)) {
      return { localId: rec.localId, remoteId: null, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'DELETE requires remoteId' };
    }
    const { data: row } = await supabaseAdmin.from('expenses').select('sync_version').eq('id', rec.remoteId).eq('clinic_id', clinicId).single();
    if (!row) return { localId: rec.localId, remoteId: rec.remoteId, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'Not found' };
    if (row.sync_version !== rec.version) {
      await recordSyncConflict({ clinicId, deviceId, tableName: 'expenses', recordId: rec.remoteId, localData: rec.payload, remoteData: row });
      return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: row.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: row.sync_version } };
    }
    const { data: upd, error } = await supabaseAdmin
      .from('expenses')
      .update({
        deleted_at: now,
        updated_at: now,
        last_writer_device_id: deviceId,
        sync_version: Number(row.sync_version || 1) + 1,
      })
      .eq('id', rec.remoteId)
      .eq('clinic_id', clinicId)
      .eq('sync_version', rec.version)
      .select('id,sync_version,updated_at')
      .maybeSingle();
    if (error) throw error;
    if (!upd) {
      return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: row.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: row.sync_version } };
    }
    return { localId: rec.localId, remoteId: upd.id, status: 'ACCEPTED' as const, version: upd.sync_version, serverUpdatedAt: upd.updated_at };
  }

  const base = {
    clinic_id: clinicId,
    category,
    description: rec.payload.description != null ? String(rec.payload.description) : null,
    amount: Number(rec.payload.amount ?? 0),
    expense_date: String(rec.payload.expenseDate ?? rec.payload.expense_date ?? now).slice(0, 10),
    payment_mode: String(rec.payload.payment_mode ?? rec.payload.paymentMode ?? 'cash').toLowerCase(),
    recorded_by: rec.payload.recorded_by != null ? String(rec.payload.recorded_by) : null,
    updated_at: now,
    last_writer_device_id: deviceId,
  };

  if (rec.operation === 'CREATE' || !rec.remoteId) {
    if (rec.localId) {
      const { data: existingLocal } = await supabaseAdmin
        .from('expenses')
        .select('id,sync_version,updated_at')
        .eq('clinic_id', clinicId)
        .eq('_local_id', rec.localId)
        .maybeSingle();
      if (existingLocal) {
        return { localId: rec.localId, remoteId: existingLocal.id, status: 'ACCEPTED' as const, version: existingLocal.sync_version, serverUpdatedAt: existingLocal.updated_at };
      }
    }
    const { data, error } = await supabaseAdmin.from('expenses').insert({ ...base, ...(rec.localId ? { _local_id: rec.localId } : {}) }).select('id,sync_version,updated_at').single();
    if (error) throw error;
    return { localId: rec.localId, remoteId: data.id, status: 'ACCEPTED' as const, version: data.sync_version, serverUpdatedAt: data.updated_at };
  }

  const { data: existing } = await supabaseAdmin.from('expenses').select('sync_version').eq('id', rec.remoteId).eq('clinic_id', clinicId).single();
  if (!existing) return { localId: rec.localId, remoteId: rec.remoteId, status: 'REJECTED' as const, version: rec.version, serverUpdatedAt: now, error: 'Not found' };
  if (existing.sync_version !== rec.version) {
    await recordSyncConflict({ clinicId, deviceId, tableName: 'expenses', recordId: rec.remoteId, localData: rec.payload, remoteData: existing });
    return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: existing.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: existing.sync_version } };
  }
  const { data, error } = await supabaseAdmin
    .from('expenses')
    .update({ ...base, sync_version: Number(existing.sync_version || 1) + 1 })
    .eq('id', rec.remoteId)
    .eq('clinic_id', clinicId)
    .eq('sync_version', rec.version)
    .select('id,sync_version,updated_at')
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    return { localId: rec.localId, remoteId: rec.remoteId, status: 'CONFLICT' as const, version: existing.sync_version, serverUpdatedAt: now, conflictData: { expectedVersion: existing.sync_version } };
  }
  return { localId: rec.localId, remoteId: data.id, status: 'ACCEPTED' as const, version: data.sync_version, serverUpdatedAt: data.updated_at };
}

async function pushInvoiceAsSale(clinicId: string, deviceId: string, rec: PushRecord, now: string) {
  if (rec.operation !== 'CREATE') {
    return {
      localId: rec.localId,
      remoteId: rec.remoteId,
      status: 'REJECTED' as const,
      version: rec.version,
      serverUpdatedAt: now,
      error: 'Only CREATE supported for invoices in v1',
    };
  }

  const rawItems = (rec.payload.items as Record<string, unknown>[]) || [];
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return {
      localId: rec.localId,
      remoteId: null,
      status: 'REJECTED' as const,
      version: rec.version,
      serverUpdatedAt: now,
      error: 'Invoice must contain at least one line item',
    };
  }

  const idempotencyKey =
    typeof rec.payload.idempotencyKey === 'string' && rec.payload.idempotencyKey.trim()
      ? rec.payload.idempotencyKey.trim()
      : typeof rec.payload.idempotency_key === 'string' && rec.payload.idempotency_key.trim()
        ? rec.payload.idempotency_key.trim()
        : rec.localId;

  return await withDbTransaction(async () => {
    const existingSale = await dbQueryOne<{ id: string; _updated_at?: string; updated_at?: string }>(
      `SELECT id, updated_at FROM sales
       WHERE clinic_id = ? AND (_local_id = ? OR idempotency_key = ?) AND _deleted = 0
       LIMIT 1`,
      [clinicId, rec.localId, idempotencyKey]
    );
    if (existingSale) {
      return {
        localId: rec.localId,
        remoteId: existingSale.id,
        status: 'ACCEPTED' as const,
        version: 1,
        serverUpdatedAt: String(existingSale.updated_at || existingSale._updated_at || now),
      };
    }

    const clinicRow = await dbQueryOne<{ organization_id?: string | null }>(
      `SELECT organization_id FROM clinics WHERE id = ?`,
      [clinicId]
    );
    let organizationId = clinicRow?.organization_id ?? null;

    const resolvedItems: {
      medicine_id: string;
      batch_id: string;
      store_id: string | null;
      organization_id: string | null;
      quantity: number;
      mrp: number;
      discount_pct: number;
      gst_rate: number;
      balance_after: number;
    }[] = [];

    for (const it of rawItems) {
      const medId = String(it.medicineRemoteId ?? it.medicine_id ?? it.medicineId ?? '');
      if (!isUuid(medId)) {
        return {
          localId: rec.localId,
          remoteId: null,
          status: 'REJECTED' as const,
          version: rec.version,
          serverUpdatedAt: now,
          error: 'Each item needs medicine UUID (medicineRemoteId)',
        };
      }

      const qty = Math.trunc(Number(it.qty ?? it.quantity ?? 0));
      if (!Number.isFinite(qty) || qty <= 0) {
        return {
          localId: rec.localId,
          remoteId: null,
          status: 'REJECTED' as const,
          version: rec.version,
          serverUpdatedAt: now,
          error: `Invalid quantity for medicine ${medId}`,
        };
      }

      const explicitBatchId = String(it.batchRemoteId ?? it.batch_id ?? it.batchId ?? '');
      const batchNumber = String(it.batch ?? it.batchNumber ?? '');

      const medRow = await dbQueryOne<{ id: string; gst_rate: number; mrp?: number; organization_id?: string | null }>(
        `SELECT id, gst_rate, organization_id FROM medicines WHERE id = ? AND clinic_id = ? AND _deleted = 0 LIMIT 1`,
        [medId, clinicId]
      );
      if (!medRow) {
        return {
          localId: rec.localId,
          remoteId: null,
          status: 'REJECTED' as const,
          version: rec.version,
          serverUpdatedAt: now,
          error: `Medicine ${medId} not found in clinic`,
        };
      }
      if (!organizationId && medRow.organization_id) {
        organizationId = medRow.organization_id;
      }

      const batchRow = isUuid(explicitBatchId)
        ? await dbQueryOne<{
            id: string;
            batch_number: string;
            expiry_date: string;
            mrp: number;
            quantity_remaining: number;
            is_disposed: boolean | number;
            store_id: string | null;
            organization_id: string | null;
          }>(
            `SELECT id, batch_number, expiry_date, mrp, quantity_remaining, is_disposed, store_id, organization_id
             FROM medicine_batches
             WHERE id = ? AND clinic_id = ? AND medicine_id = ? AND _deleted = 0
             FOR UPDATE`,
            [explicitBatchId, clinicId, medId]
          )
        : await dbQueryOne<{
            id: string;
            batch_number: string;
            expiry_date: string;
            mrp: number;
            quantity_remaining: number;
            is_disposed: boolean | number;
            store_id: string | null;
            organization_id: string | null;
          }>(
            `SELECT id, batch_number, expiry_date, mrp, quantity_remaining, is_disposed, store_id, organization_id
             FROM medicine_batches
             WHERE clinic_id = ? AND medicine_id = ? AND batch_number = ? AND _deleted = 0
             LIMIT 1 FOR UPDATE`,
            [clinicId, medId, batchNumber]
          );

      if (!batchRow) {
        return {
          localId: rec.localId,
          remoteId: null,
          status: 'REJECTED' as const,
          version: rec.version,
          serverUpdatedAt: now,
          error: `No batch for medicine ${medId} batch ${batchNumber || explicitBatchId}`,
        };
      }
      if (batchRow.is_disposed === true || batchRow.is_disposed === 1) {
        return {
          localId: rec.localId,
          remoteId: null,
          status: 'REJECTED' as const,
          version: rec.version,
          serverUpdatedAt: now,
          error: `Batch ${batchRow.batch_number} is disposed`,
        };
      }
      if (Number(batchRow.quantity_remaining) < qty) {
        return {
          localId: rec.localId,
          remoteId: null,
          status: 'REJECTED' as const,
          version: rec.version,
          serverUpdatedAt: now,
          error: `Insufficient stock for batch ${batchRow.batch_number} (available ${batchRow.quantity_remaining}, requested ${qty})`,
        };
      }
      if (!organizationId && batchRow.organization_id) {
        organizationId = batchRow.organization_id;
      }

      const unitPrice = Number(batchRow.mrp ?? it.unitPrice ?? it.mrp ?? 0);
      const gstRate = Number(medRow.gst_rate ?? it.gst ?? it.gst_rate ?? 0);
      const discountPct = Math.min(100, Math.max(0, Number(it.discount ?? it.discount_pct ?? 0)));

      resolvedItems.push({
        medicine_id: medId,
        batch_id: batchRow.id,
        store_id: batchRow.store_id ?? null,
        organization_id: batchRow.organization_id ?? organizationId,
        quantity: qty,
        mrp: unitPrice,
        discount_pct: discountPct,
        gst_rate: gstRate,
        balance_after: Number(batchRow.quantity_remaining) - qty,
      });
    }

    const rawCustomerId = rec.payload.customerId ?? rec.payload.customer_id ?? null;
    const customerId = rawCustomerId && isUuid(String(rawCustomerId)) ? String(rawCustomerId) : null;
    const body = {
      customer_id: customerId,
      discount: Math.max(0, Number(rec.payload.discount ?? 0)),
      payment_mode: String(rec.payload.paymentMode ?? rec.payload.payment_mode ?? 'cash').toLowerCase(),
      payment_status: String(rec.payload.paymentStatus ?? rec.payload.payment_status ?? 'paid').toLowerCase(),
      paid_amount: Math.max(0, Number(rec.payload.paid_amount ?? rec.payload.total ?? 0)),
      items: resolvedItems.map((it) => ({
        medicine_id: it.medicine_id,
        batch_id: it.batch_id,
        quantity: it.quantity,
        mrp: it.mrp,
        discount_pct: it.discount_pct,
        gst_rate: it.gst_rate,
      })),
    };

    const parsed = createSaleSchema.safeParse(body);
    if (!parsed.success) {
      return {
        localId: rec.localId,
        remoteId: null,
        status: 'REJECTED' as const,
        version: rec.version,
        serverUpdatedAt: now,
        error: parsed.error.message,
      };
    }

    const grandCalc = Money.calculateGrandTotal({
      items: resolvedItems.map((it) => ({
        quantity: it.quantity,
        unitPrice: it.mrp,
        discountPct: it.discount_pct,
        gstRate: it.gst_rate,
      })),
      billDiscount: parsed.data.discount,
      paidAmount: parsed.data.payment_mode === 'credit' ? 0 : parsed.data.paid_amount,
      priceIncludesTax: true,
    });

    if (customerId) {
      const customerRow = await dbQueryOne<{ id: string }>(
        `SELECT id FROM customers WHERE id = ? AND clinic_id = ? AND _deleted = 0 FOR UPDATE`,
        [customerId, clinicId]
      );
      if (!customerRow) {
        return {
          localId: rec.localId,
          remoteId: null,
          status: 'REJECTED' as const,
          version: rec.version,
          serverUpdatedAt: now,
          error: 'Customer not found in clinic',
        };
      }
    } else if (grandCalc.balanceDue > 0 || parsed.data.payment_mode === 'credit') {
      return {
        localId: rec.localId,
        remoteId: null,
        status: 'REJECTED' as const,
        version: rec.version,
        serverUpdatedAt: now,
        error: 'Anonymous walk-in sales cannot leave an unpaid credit balance',
      };
    }

    // Atomically deduct batch stock inside transaction with conditional guard
    const defaultStoreId = resolvedItems.find((i) => i.store_id)?.store_id ?? null;
    for (const item of resolvedItems) {
      const deductRes = await dbExecute(
        `UPDATE medicine_batches
         SET quantity_remaining = quantity_remaining - ?, updated_at = ?
         WHERE id = ? AND clinic_id = ? AND quantity_remaining >= ?`,
        [item.quantity, now, item.batch_id, clinicId, item.quantity]
      );
      if (deductRes.changes === 0) {
        throw new Error(`Insufficient stock during atomic deduction for batch ${item.batch_id}`);
      }
      if (item.organization_id && item.store_id) {
        await InventoryPositionService.adjustStock({
          organizationId: item.organization_id,
          medicineId: item.medicine_id,
          batchId: item.batch_id,
          locationType: 'STORE',
          storeId: item.store_id,
          quantityDelta: -item.quantity,
        });
      }
    }

    const invoiceNumber =
      (typeof rec.payload.invoiceNumber === 'string' && rec.payload.invoiceNumber.trim()) ||
      (isPostgresActive()
        ? await cloudDocumentNumber(clinicId, 'CLI')
        : await generateInvoiceNumber(clinicId).catch(() => cloudDocumentNumber(clinicId, 'CLI')));

    const saleId = uuidv4();
    await dbMutate({
      table: 'sales',
      operation: 'INSERT',
      data: {
        id: saleId,
        _local_id: rec.localId,
        organization_id: organizationId,
        store_id: defaultStoreId,
        clinic_id: clinicId,
        customer_id: customerId,
        invoice_number: invoiceNumber,
        sale_date: now,
        subtotal: grandCalc.subtotal,
        discount: grandCalc.totalDiscount,
        gst_amount: grandCalc.totalGst,
        net_amount: grandCalc.grandTotal,
        grand_total: grandCalc.grandTotal,
        payment_mode: parsed.data.payment_mode,
        payment_status:
          grandCalc.balanceDue <= 0 ? 'paid' : grandCalc.paidAmount > 0 ? 'partial' : 'credit',
        paid_amount: grandCalc.paidAmount,
        balance_due: grandCalc.balanceDue,
        idempotency_key: idempotencyKey,
      },
    });

    for (const item of resolvedItems) {
      const lineCalc = Money.calculateLineItem({
        quantity: item.quantity,
        unitPrice: item.mrp,
        discountPct: item.discount_pct,
        gstRate: item.gst_rate,
        priceIncludesTax: true,
      });

      await dbMutate({
        table: 'sale_items',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          organization_id: item.organization_id ?? organizationId,
          store_id: item.store_id ?? defaultStoreId,
          clinic_id: clinicId,
          sale_id: saleId,
          medicine_id: item.medicine_id,
          batch_id: item.batch_id,
          quantity: item.quantity,
          unit_price: lineCalc.unitPrice,
          discount_pct: lineCalc.discountPct,
          gst_rate: lineCalc.gstRate,
          total: lineCalc.total,
          mrp_paise: Money.toPaise(lineCalc.unitPrice),
          unit_price_paise: Money.toPaise(lineCalc.unitPrice),
          discount_amount_paise: Money.toPaise(lineCalc.discountAmount),
          taxable_amount_paise: Money.toPaise(lineCalc.taxableAmount),
          tax_amount_paise: Money.toPaise(lineCalc.gstAmount),
        },
      });

      await dbMutate({
        table: 'stock_ledger',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          organization_id: item.organization_id ?? organizationId,
          store_id: item.store_id ?? defaultStoreId,
          location_type: item.store_id || defaultStoreId ? 'STORE' : null,
          clinic_id: clinicId,
          medicine_id: item.medicine_id,
          batch_id: item.batch_id,
          movement_type: 'SALE',
          quantity_delta: -item.quantity,
          balance_after: item.balance_after,
          reference_id: saleId,
          reference_type: 'INVOICE',
          notes: `Offline Sync Invoice ${invoiceNumber} (device ${deviceId})`,
        },
      });
    }

    if (customerId && grandCalc.balanceDue > 0) {
      await dbExecute(
        `UPDATE customers
         SET outstanding_balance = COALESCE(outstanding_balance, 0) + ?, updated_at = ?
         WHERE id = ? AND clinic_id = ?`,
        [grandCalc.balanceDue, now, customerId, clinicId]
      );
    }

    return {
      localId: rec.localId,
      remoteId: saleId,
      status: 'ACCEPTED' as const,
      version: 1,
      serverUpdatedAt: now,
    };
  });
}

function mapMedicineRow(r: Record<string, unknown>) {
  return {
    ...r,
    genericName: r.generic_name,
    hsn: r.hsn_code,
    gst: r.gst_rate,
    minStock: r.low_stock_threshold,
    remoteId: r.id,
    version: r.sync_version,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
  };
}

function mapCustomerRow(r: Record<string, unknown>) {
  return {
    ...r,
    totalPurchases: r.total_purchases,
    outstandingBalance: r.outstanding_balance,
    remoteId: r.id,
    version: r.sync_version,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
  };
}

function mapSupplierRow(r: Record<string, unknown>) {
  return {
    ...r,
    contactPerson: null,
    remoteId: r.id,
    version: r.sync_version,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
  };
}

function mapExpenseRow(r: Record<string, unknown>) {
  return {
    ...r,
    expenseDate: r.expense_date,
    remoteId: r.id,
    version: r.sync_version,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
  };
}

function mapSaleAsInvoice(r: Record<string, unknown>) {
  return {
    ...r,
    table: 'invoices',
    invoiceNumber: r.invoice_number,
    customerId: r.customer_id,
    billedAt: r.sale_date,
    remoteId: r.id,
    version: r.sync_version,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
  };
}

type CompositeTableCursor = {
  updatedAt: string;
  id: string;
};

function parseCompositeCursorParam(
  sinceParam: string
): { globalSince: string; cursors: Record<string, CompositeTableCursor> } {
  if (!sinceParam || sinceParam === 'never') {
    return { globalSince: new Date(0).toISOString(), cursors: {} };
  }

  let jsonCandidate = '';
  if (sinceParam.startsWith('v1:')) {
    try {
      jsonCandidate = Buffer.from(sinceParam.slice(3), 'base64url').toString('utf8');
    } catch {
      jsonCandidate = '';
    }
  } else if (sinceParam.trim().startsWith('{')) {
    jsonCandidate = sinceParam.trim();
  }

  if (jsonCandidate) {
    try {
      const decoded = JSON.parse(jsonCandidate) as {
        since?: string;
        cursors?: Record<string, { updatedAt?: string; id?: string }>;
      };
      const globalSince =
        decoded.since && !Number.isNaN(new Date(decoded.since).getTime())
          ? new Date(decoded.since).toISOString()
          : new Date(0).toISOString();
      const cursors: Record<string, CompositeTableCursor> = {};
      if (decoded.cursors && typeof decoded.cursors === 'object') {
        for (const [k, v] of Object.entries(decoded.cursors)) {
          if (v && typeof v.updatedAt === 'string' && !Number.isNaN(new Date(v.updatedAt).getTime())) {
            cursors[k] = {
              updatedAt: new Date(v.updatedAt).toISOString(),
              id: typeof v.id === 'string' ? v.id : '',
            };
          }
        }
      }
      return { globalSince, cursors };
    } catch {
      // Fall through to legacy timestamp parser
    }
  }

  return { globalSince: parseSince(sinceParam), cursors: {} };
}

export async function pullChanges(
  clinicId: string,
  deviceId: string,
  sinceParam: string,
  tablesCsv: string,
  limit: number
) {
  const { globalSince, cursors: initialCursors } = parseCompositeCursorParam(sinceParam);
  const tables = tablesCsv.split(',').map((t) => t.trim()).filter(Boolean);
  const lim = Math.min(Math.max(limit || 500, 1), 500);
  const serverTime = new Date().toISOString();

  const changes: {
    table: string;
    remoteId: string;
    operation: 'UPSERT' | 'DELETE';
    version: number;
    updatedAt: string;
    deletedAt: string | null;
    data: Record<string, unknown>;
  }[] = [];

  const nextCursors: Record<string, CompositeTableCursor> = { ...initialCursors };
  let anyTableHasMore = false;

  const pushRows = (
    tableKey: string,
    rows: Record<string, unknown>[],
    mapper: (r: Record<string, unknown>) => Record<string, unknown>,
    perTableLimit: number
  ) => {
    if (rows.length >= perTableLimit) {
      anyTableHasMore = true;
    }
    for (const r of rows) {
      const deletedAt = (r.deleted_at as string) || null;
      const updatedAt = String(r.updated_at || r.created_at || serverTime);
      const id = String(r.id || '');
      changes.push({
        table: tableKey,
        remoteId: id,
        operation: deletedAt ? 'DELETE' : 'UPSERT',
        version: Number(r.sync_version ?? 1),
        updatedAt,
        deletedAt,
        data: mapper(r),
      });
      nextCursors[tableKey] = { updatedAt, id };
    }
  };

  const tableMap: Record<
    string,
    { dbTable: string; mapper: (r: Record<string, unknown>) => Record<string, unknown> }
  > = {
    medicines: { dbTable: 'medicines', mapper: mapMedicineRow },
    customers: { dbTable: 'customers', mapper: mapCustomerRow },
    suppliers: { dbTable: 'suppliers', mapper: mapSupplierRow },
    expenses: { dbTable: 'expenses', mapper: mapExpenseRow },
    invoices: { dbTable: 'sales', mapper: mapSaleAsInvoice },
    purchases: {
      dbTable: 'purchases',
      mapper: (r) => ({
        ...r,
        remoteId: r.id,
        version: r.sync_version,
        updatedAt: r.updated_at,
        deletedAt: r.deleted_at,
      }),
    },
  };

  const queriedTables = new Set<string>();
  for (let idx = 0; idx < tables.length; idx++) {
    if (changes.length >= lim) break;
    const t = tables[idx]!;
    const spec = tableMap[t];
    if (!spec) continue;
    queriedTables.add(t);

    // Fair remaining quota per table so an earlier large table never starves later tables
    const remainingBudget = lim - changes.length;
    const remainingTables = Math.max(1, tables.length - idx);
    const perTableLimit = Math.max(1, Math.ceil(remainingBudget / remainingTables));

    const prevCur = nextCursors[t] ?? { updatedAt: globalSince, id: '' };
    const { updatedAt: curUpdatedAt, id: curId } = prevCur;

    let query = supabaseAdmin
      .from(spec.dbTable)
      .select('*')
      .eq('clinic_id', clinicId);

    if (curId && isUuid(curId)) {
      query = query.or(`updated_at.gt.${curUpdatedAt},and(updated_at.eq.${curUpdatedAt},id.gt.${curId})`);
    } else {
      query = query.gt('updated_at', curUpdatedAt);
    }

    const { data, error } = await query
      .order('updated_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(perTableLimit);
    if (error) throw error;

    pushRows(t, data || [], spec.mapper, perTableLimit);
  }

  for (const t of tables) {
    if (!nextCursors[t]) {
      nextCursors[t] = queriedTables.has(t)
        ? { updatedAt: serverTime, id: '' }
        : { updatedAt: globalSince, id: '' };
    }
  }

  const hasMore = changes.length >= lim || anyTableHasMore;
  const cursorTsWatermark =
    changes.length > 0
      ? changes.reduce((minTs, c) => (c.updatedAt < minTs ? c.updatedAt : minTs), changes[0]!.updatedAt)
      : serverTime;
  const encodedCursor =
    'v1:' +
    Buffer.from(
      JSON.stringify({ v: 1, since: cursorTsWatermark, cursors: nextCursors }),
      'utf8'
    ).toString('base64url');

  await supabaseAdmin.from('device_sync_cursors').upsert(
    {
      clinic_id: clinicId,
      device_id: deviceId,
      cursor_ts: hasMore ? cursorTsWatermark : serverTime,
      updated_at: serverTime,
    },
    { onConflict: 'clinic_id,device_id' }
  );

  return {
    cursor: encodedCursor,
    cursorTs: hasMore ? cursorTsWatermark : serverTime,
    cursors: nextCursors,
    hasMore,
    changes,
    serverTime,
    totalChanges: changes.length,
  };
}

export async function seedFullPage(clinicId: string, page: number, limit: number) {
  const lim = Math.min(Math.max(limit, 1), 1000);
  const offset = (Math.max(page, 1) - 1) * lim;
  const serverTime = new Date().toISOString();

  const [med, cust, sup, sal, pur, exp] = await Promise.all([
    supabaseAdmin
      .from('medicines')
      .select('*')
      .eq('clinic_id', clinicId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + lim - 1),
    supabaseAdmin
      .from('customers')
      .select('*')
      .eq('clinic_id', clinicId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + lim - 1),
    supabaseAdmin
      .from('suppliers')
      .select('*')
      .eq('clinic_id', clinicId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + lim - 1),
    supabaseAdmin
      .from('sales')
      .select('*, sale_items(*)')
      .eq('clinic_id', clinicId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + lim - 1),
    supabaseAdmin
      .from('purchases')
      .select('*')
      .eq('clinic_id', clinicId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + lim - 1),
    supabaseAdmin
      .from('expenses')
      .select('*')
      .eq('clinic_id', clinicId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + lim - 1),
  ]);

  return {
    page,
    limit: lim,
    serverTime,
    medicines: med.data || [],
    customers: cust.data || [],
    suppliers: sup.data || [],
    invoices: sal.data || [],
    purchases: pur.data || [],
    expenses: exp.data || [],
    errors: [med.error, cust.error, sup.error, sal.error, pur.error, exp.error].filter(Boolean),
  };
}
