import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase';
import { dbQuery, dbQueryOne, isPostgresActive } from '../lib/repo';
import { validateUUID } from '../middleware/security';
import { signShareToken, verifyShareToken } from '../lib/shareToken';

export const publicRouter = Router();

export function signPublicInvoiceToken(saleId: string): string {
  return signShareToken('invoice', saleId);
}

export function verifyPublicInvoiceToken(saleId: string, token: unknown): boolean {
  return verifyShareToken('invoice', saleId, token);
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// GET /public/invoice/:sale_id?t=<hmac>
// Requires signed share token ?t= so customer invoices cannot be enumerated publicly.
publicRouter.get('/invoice/:sale_id', async (req, res, next) => {
  try {
    const saleId = req.params.sale_id;
    if (!validateUUID(saleId)) {
      return res.status(400).send('<h1>Invalid Invoice Reference</h1>');
    }

    if (!verifyPublicInvoiceToken(saleId, req.query.t)) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      return res.status(403).send('<h1>Invalid or Expired Invoice Link</h1>');
    }

    let sale: any = null;
    let clinic: any = null;

    if (isPostgresActive()) {
      sale = await dbQueryOne<any>(
        `SELECT s.*, c.name AS customer_name
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
         WHERE s.id = ? AND s.deleted_at IS NULL
         LIMIT 1`,
        [saleId],
      );
      if (sale) {
        const items = await dbQuery<any>(
          `SELECT si.*, m.name AS medicine_name, m.hsn_code,
                  mb.batch_number, mb.expiry_date
           FROM sale_items si
           LEFT JOIN medicines m ON m.id = si.medicine_id
           LEFT JOIN medicine_batches mb ON mb.id = si.batch_id
           WHERE si.sale_id = ? AND si.deleted_at IS NULL`,
          [saleId],
        );
        sale.customers = sale.customer_name ? { name: sale.customer_name } : null;
        sale.sale_items = items.map((item) => ({
          ...item,
          medicines: item.medicine_name ? { name: item.medicine_name, hsn_code: item.hsn_code } : null,
          medicine_batches: item.batch_number
            ? { batch_number: item.batch_number, expiry_date: item.expiry_date }
            : null,
        }));
        clinic = await dbQueryOne<any>('SELECT * FROM clinics WHERE id = ? LIMIT 1', [sale.clinic_id]);
      }
    } else {
      const { data: sbSale, error } = await supabaseAdmin
        .from('sales')
        .select('*, customers(*), sale_items(*, medicines(name, hsn_code), medicine_batches(batch_number, expiry_date))')
        .eq('id', saleId)
        .is('deleted_at', null)
        .single();
      if (!error && sbSale) {
        sale = sbSale;
        const { data: sbClinic } = await supabaseAdmin
          .from('clinics')
          .select('*')
          .eq('id', sale.clinic_id)
          .single();
        clinic = sbClinic;
      }
    }

    if (!sale) {
      return res.status(404).send('<h1>Invoice Not Found</h1>');
    }

    // Customer & medical invoice data must never be cached on shared proxies or CDNs
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');

    const saleDateLabel = sale.sale_date ? new Date(sale.sale_date).toLocaleString('en-IN') : 'N/A';
    const items = Array.isArray(sale.sale_items) ? sale.sale_items : [];

    const rowsHtml = items
      .map((item: any) => {
        const batchNo = escapeHtml(item.medicine_batches?.batch_number || 'N/A');
        const expIso = item.medicine_batches?.expiry_date
          ? new Date(item.medicine_batches.expiry_date)
          : null;
        const expLabel =
          expIso && Number.isFinite(expIso.getTime()) ? expIso.toISOString().substring(0, 7) : 'N/A';
        return `
          <tr>
            <td>${escapeHtml(item.medicines?.name || 'Item')}</td>
            <td>${batchNo} / ${escapeHtml(expLabel)}</td>
            <td>${escapeHtml(item.quantity)}</td>
            <td class="right">${Number(item.mrp || 0).toFixed(2)}</td>
            <td class="right">${Number(item.total || 0).toFixed(2)}</td>
          </tr>
        `;
      })
      .join('');

    const html = `
      <html>
        <head>
          <meta charset="utf-8" />
          <style>
            body { font-family: 'Helvetica', sans-serif; padding: 20px; max-width: 800px; margin: auto; }
            table { width: 100%; border-collapse: collapse; margin-top: 20px; }
            th, td { border: 1px solid #ddd; padding: 10px; text-align: left; }
            .right { text-align: right; }
            .header-info { margin-bottom: 20px; }
            .total-row th { background-color: #f8f9fa; }
          </style>
        </head>
        <body>
          <div class="header-info">
            <h2>${escapeHtml(clinic?.name || 'Pharmacy')}</h2>
            <p>${escapeHtml(clinic?.address || '')}<br/>
            <strong>GSTIN:</strong> ${escapeHtml(clinic?.gstin || 'N/A')}<br/>
            <strong>DL No:</strong> ${escapeHtml(clinic?.drug_licence_number || 'N/A')}</p>
          </div>
          <hr />
          <h3>Invoice #${escapeHtml(sale.invoice_number)}</h3>
          <p>
             <strong>Date:</strong> ${escapeHtml(saleDateLabel)}<br/>
             <strong>Customer:</strong> ${escapeHtml(sale.customers?.name || 'Walk-in')}
          </p>
          <table>
             <thead>
               <tr>
                 <th>Item</th>
                 <th>Batch / Exp</th>
                 <th>Qty</th>
                 <th class="right">MRP</th>
                 <th class="right">Total</th>
               </tr>
             </thead>
             <tbody>${rowsHtml}</tbody>
             <tfoot>
               <tr class="total-row"><th colspan="4" class="right">Subtotal</th><th class="right">${Number(sale.subtotal || 0).toFixed(2)}</th></tr>
               <tr class="total-row"><th colspan="4" class="right">Discount</th><th class="right">${Number(sale.discount || 0).toFixed(2)}</th></tr>
               <tr class="total-row"><th colspan="4" class="right">GST</th><th class="right">${Number(sale.gst_amount || 0).toFixed(2)}</th></tr>
               <tr class="total-row"><th colspan="4" class="right"><strong>Grand Total</strong></th><th class="right"><strong>${Number(sale.net_amount || 0).toFixed(2)}</strong></th></tr>
             </tfoot>
          </table>
          <p style="margin-top:40px; font-size:12px; color: #555; text-align: center;">${escapeHtml(clinic?.invoice_footer || '')}</p>
        </body>
      </html>
    `;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    next(err);
  }
});
