import { Response } from 'express';
import { logger } from './logger';

/**
 * SSE (Server-Sent Events) Manager
 *
 * Maintains a map of clinicId -> connected SSE clients.
 * Used to broadcast real-time events (e.g. EXPENSE_ADDED) to all
 * connected mobile and desktop clients for that clinic.
 */

const clients: Map<string, Response[]> = new Map();
const MAX_CLIENTS_PER_CLINIC = 50;
const MAX_TOTAL_CLIENTS = 1000;

function totalConnectedCount(): number {
  let count = 0;
  for (const list of clients.values()) count += list.length;
  return count;
}

/**
 * Register a new SSE client for a given clinic with bounded connection caps.
 */
export function addClient(clinicId: string, res: Response): void {
  if (res.destroyed || res.writableEnded) return;
  if (!clients.has(clinicId)) clients.set(clinicId, []);
  const clinicList = clients.get(clinicId)!;

  while (clinicList.length >= MAX_CLIENTS_PER_CLINIC) {
    const oldest = clinicList.shift();
    if (oldest && !oldest.destroyed && !oldest.writableEnded) {
      try {
        oldest.end();
      } catch {
        // ignore close error
      }
    }
  }

  if (totalConnectedCount() >= MAX_TOTAL_CLIENTS) {
    for (const [cid, list] of clients.entries()) {
      if (list.length > 0) {
        const oldest = list.shift();
        if (!list.length) clients.delete(cid);
        if (oldest && !oldest.destroyed && !oldest.writableEnded) {
          try {
            oldest.end();
          } catch {
            // ignore close error
          }
        }
        break;
      }
    }
  }

  if (!clients.has(clinicId)) clients.set(clinicId, []);
  clients.get(clinicId)!.push(res);
  logger.debug('SSE client connected', { clinic_id: clinicId, total_clients: clients.get(clinicId)!.length });
}

/**
 * Close all open SSE client connections during graceful server shutdown.
 */
export function closeAllClients(): number {
  let closed = 0;
  for (const list of clients.values()) {
    for (const res of list) {
      if (!res.destroyed && !res.writableEnded) {
        try {
          res.write('data: {"type":"SERVER_SHUTDOWN"}\n\n');
          res.end();
          closed++;
        } catch {
          // ignore write error on closing socket
        }
      }
    }
  }
  clients.clear();
  return closed;
}

/**
 * Remove a disconnected SSE client.
 */
export function removeClient(clinicId: string, res: Response): void {
  const list = clients.get(clinicId) || [];
  const remaining = list.filter((r) => r !== res && !r.destroyed && !r.writableEnded);
  if (remaining.length) clients.set(clinicId, remaining);
  else clients.delete(clinicId);
  logger.debug('SSE client removed', { clinic_id: clinicId, remaining_clients: remaining.length });
}

/**
 * Broadcast an event to all connected SSE clients for a clinic.
 */
export function broadcastToClinic(clinicId: string, event: object): void {
  const list = clients.get(clinicId) || [];
  if (list.length === 0) return;

  const data = `data: ${JSON.stringify(event)}\n\n`;
  let sent = 0;
  const stale: Response[] = [];

  for (const res of list) {
    if (res.destroyed || res.writableEnded) {
      stale.push(res);
      continue;
    }
    try {
      res.write(data);
      sent++;
    } catch {
      stale.push(res);
    }
  }

  for (const dead of stale) {
    removeClient(clinicId, dead);
  }

  logger.debug('SSE broadcast completed', {
    clinic_id: clinicId,
    event_type: (event as any).type ?? 'event',
    sent,
    total: list.length,
  });
}
