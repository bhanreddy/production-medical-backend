export type Gstr1Item = {
  num: number;
  itm_det: {
    txval: number;
    rt: number;
    camt: number;
    samt: number;
    iamt?: number;
  };
};

export type Gstr1B2BInvoice = {
  inum: string;
  idt: string;
  val: number;
  pos: string;
  rchrg: 'N';
  itms: Gstr1Item[];
};

export type Gstr1CreditNote = {
  nt_num: string;
  nt_dt: string;
  ntty: 'C';
  val: number;
  pos: string;
  itms: Gstr1Item[];
};

export type Gstr1Payload = {
  gstin: string;
  fp: string;
  b2b: Array<{ ctin: string; inv: Gstr1B2BInvoice[] }>;
  cdnr: Array<{ ctin: string; nt: Gstr1CreditNote[] }>;
  b2cs: Array<{ sply_ty: 'INTRA' | 'INTER'; pos: string; rt: number; txval: number; camt: number; samt: number; iamt?: number }>;
  hsn: {
    data: Array<{
      num: number;
      hsn_sc: string;
      desc: string;
      uqc: string;
      qty: number;
      val: number;
      txval: number;
      camt: number;
      samt: number;
      iamt?: number;
    }>;
  };
};

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function filingPeriod(month: number, year: number): string {
  return `${pad2(month)}${year}`;
}

export function posFromGstin(gstin: string | null | undefined, fallback: string): string {
  if (gstin && /^[0-9]{2}/.test(gstin)) {
    return gstin.slice(0, 2);
  }
  return fallback;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export type SaleRowForGstr1 = {
  invoice_number: string;
  sale_date: string;
  net_amount: number;
  customer_gstin: string | null;
  is_return?: boolean;
  is_interstate?: boolean;
  items: Array<{
    total: number;
    gst_rate: number;
    quantity: number;
    hsn_code: string | null;
    medicine_name: string;
  }>;
};

export function buildGstr1Payload(
  clinicGstin: string,
  month: number,
  year: number,
  sales: SaleRowForGstr1[]
): Gstr1Payload {
  const fp = filingPeriod(month, year);
  const defaultPos = posFromGstin(clinicGstin, '27');

  const b2bMap = new Map<string, Gstr1B2BInvoice[]>();
  const cdnrMap = new Map<string, Gstr1CreditNote[]>();
  const b2csMap = new Map<string, { sply_ty: 'INTRA' | 'INTER'; pos: string; rt: number; txval: number; camt: number; samt: number; iamt: number }>();
  const hsnMap = new Map<
    string,
    { hsn_sc: string; desc: string; qty: number; val: number; txval: number; camt: number; samt: number; iamt: number }
  >();

  let hsnNum = 0;

  for (const sale of sales) {
    const idt = new Date(sale.sale_date);
    const idtStr = `${pad2(idt.getDate())}-${pad2(idt.getMonth() + 1)}-${idt.getFullYear()}`;
    const isReturn = Boolean(sale.is_return);
    const sign = isReturn ? -1 : 1;
    const customerGstin = sale.customer_gstin?.trim() || null;
    const custPos = posFromGstin(customerGstin, defaultPos);
    const isInterstate = Boolean(sale.is_interstate) || (Boolean(customerGstin) && custPos !== defaultPos);
    const splyType: 'INTRA' | 'INTER' = isInterstate ? 'INTER' : 'INTRA';
    const placeOfSupply = customerGstin ? custPos : defaultPos;

    const rawLineSum = sale.items.reduce((sum, l) => sum + Math.abs(Number(l.total || 0)), 0);
    const saleNetAbs = Math.abs(Number(sale.net_amount || 0));
    const billRatio = rawLineSum > 0 && saleNetAbs >= 0 ? saleNetAbs / rawLineSum : 1;

    let invVal = 0;
    const itms: Gstr1Item[] = [];
    let lineNum = 0;

    for (const line of sale.items) {
      const lineGross = round2(Math.abs(Number(line.total)) * billRatio);
      const rt = Number(line.gst_rate || 0);
      const txval = round2(lineGross / (1 + rt / 100));
      const gst = round2(lineGross - txval);
      const camt = isInterstate ? 0 : round2(gst / 2);
      const samt = isInterstate ? 0 : round2(gst - camt);
      const iamt = isInterstate ? gst : 0;
      lineNum += 1;
      itms.push({
        num: lineNum,
        itm_det: isInterstate
          ? { txval, rt, camt: 0, samt: 0, iamt }
          : { txval, rt, camt, samt },
      });
      invVal = round2(invVal + lineGross);

      const hsnKey = line.hsn_code || 'NA';
      const cur = hsnMap.get(hsnKey) || {
        hsn_sc: hsnKey === 'NA' ? '3004' : hsnKey,
        desc: line.medicine_name?.slice(0, 30) || 'Medicines',
        qty: 0,
        val: 0,
        txval: 0,
        camt: 0,
        samt: 0,
        iamt: 0,
      };
      cur.qty += sign * Math.abs(Number(line.quantity || 0));
      cur.val = round2(cur.val + sign * lineGross);
      cur.txval = round2(cur.txval + sign * txval);
      cur.camt = round2(cur.camt + sign * camt);
      cur.samt = round2(cur.samt + sign * samt);
      cur.iamt = round2(cur.iamt + sign * iamt);
      hsnMap.set(hsnKey, cur);
    }

    if (customerGstin && customerGstin.length >= 15) {
      const ctin = customerGstin.toUpperCase();
      if (isReturn) {
        const list = cdnrMap.get(ctin) || [];
        list.push({
          nt_num: sale.invoice_number,
          nt_dt: idtStr,
          ntty: 'C',
          val: invVal,
          pos: placeOfSupply,
          itms,
        });
        cdnrMap.set(ctin, list);
      } else {
        const list = b2bMap.get(ctin) || [];
        list.push({
          inum: sale.invoice_number,
          idt: idtStr,
          pos: placeOfSupply,
          rchrg: 'N',
          val: invVal,
          itms,
        });
        b2bMap.set(ctin, list);
      }
    } else {
      for (const line of sale.items) {
        const lineGross = round2(Math.abs(Number(line.total)) * billRatio);
        const rt = Number(line.gst_rate || 0);
        const txval = round2(lineGross / (1 + rt / 100));
        const gst = round2(lineGross - txval);
        const camt = isInterstate ? 0 : round2(gst / 2);
        const samt = isInterstate ? 0 : round2(gst - camt);
        const iamt = isInterstate ? gst : 0;
        const key = `${splyType}|${placeOfSupply}|${rt}`;
        const cur = b2csMap.get(key) || { sply_ty: splyType, pos: placeOfSupply, rt, txval: 0, camt: 0, samt: 0, iamt: 0 };
        cur.txval = round2(cur.txval + sign * txval);
        cur.camt = round2(cur.camt + sign * camt);
        cur.samt = round2(cur.samt + sign * samt);
        cur.iamt = round2(cur.iamt + sign * iamt);
        b2csMap.set(key, cur);
      }
    }
  }

  const b2b = Array.from(b2bMap.entries()).map(([ctin, inv]) => ({ ctin, inv }));
  const cdnr = Array.from(cdnrMap.entries()).map(([ctin, nt]) => ({ ctin, nt }));
  const b2cs = Array.from(b2csMap.values()).map((row) =>
    row.sply_ty === 'INTER'
      ? { sply_ty: row.sply_ty, pos: row.pos, rt: row.rt, txval: row.txval, camt: 0, samt: 0, iamt: row.iamt }
      : { sply_ty: row.sply_ty, pos: row.pos, rt: row.rt, txval: row.txval, camt: row.camt, samt: row.samt },
  );

  const hsnData = Array.from(hsnMap.values()).map((row) => {
    hsnNum += 1;
    return {
      num: hsnNum,
      hsn_sc: row.hsn_sc,
      desc: row.desc,
      uqc: 'NOS',
      qty: row.qty,
      val: row.val,
      txval: row.txval,
      camt: row.camt,
      samt: row.samt,
      ...(row.iamt !== 0 ? { iamt: row.iamt } : {}),
    };
  });

  return {
    gstin: clinicGstin || '',
    fp,
    b2b,
    cdnr,
    b2cs,
    hsn: { data: hsnData },
  };
}
