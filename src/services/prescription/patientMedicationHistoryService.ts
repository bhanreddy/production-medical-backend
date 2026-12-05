import { dbQuery, dbQueryOne } from '../../lib/repo';
import { DispensingEvent, PatientAllergy, Prescription } from '../../domain/prescriptionTypes';

export interface PatientMedicationHistory {
  patientId: string;
  patientName?: string;
  allergies: PatientAllergy[];
  prescriptions: Prescription[];
  dispensingTimeline: DispensingEvent[];
  activeMedications: Array<{
    medicineId: string;
    medicineName: string;
    lastDispensedAt: string;
    quantityDispensed: number;
    sourceLabel: string;
  }>;
}

export class PatientMedicationHistoryService {
  static async getPatientHistory(patientId: string, organizationId?: string): Promise<PatientMedicationHistory> {
    const cust = await dbQueryOne<any>(
      `SELECT * FROM customers WHERE (id = ? OR _local_id = ?) AND _deleted = 0` +
        (organizationId
          ? ` AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?)) OR clinic_id = ?)`
          : ''),
      [patientId, patientId, ...(organizationId ? [organizationId, organizationId, organizationId] : [])]
    );

    const allergies = await dbQuery<any>(
      'SELECT * FROM patient_allergies WHERE patient_id = ? AND active = 1 AND _deleted = 0' + (organizationId ? ' AND organization_id = ?' : '') + ' ORDER BY created_at DESC',
      [patientId, ...(organizationId ? [organizationId] : [])]
    );

    const rxRows = await dbQuery<any>(
      'SELECT * FROM prescriptions WHERE patient_id = ? AND _deleted = 0' + (organizationId ? ' AND organization_id = ?' : '') + ' ORDER BY created_at DESC',
      [patientId, ...(organizationId ? [organizationId] : [])]
    );

    if (rxRows.length > 0) {
      const rxIds = rxRows.map((rx) => rx.id || rx._local_id).filter(Boolean);
      const allItems = await dbQuery<any>(
        `SELECT * FROM prescription_items WHERE prescription_id IN (${rxIds.map(() => '?').join(',')}) AND _deleted = 0 ORDER BY sequence ASC`,
        rxIds
      );
      const byRx = new Map<string, any[]>();
      for (const item of allItems) {
        const list = byRx.get(item.prescription_id) || [];
        list.push(item);
        byRx.set(item.prescription_id, list);
      }
      rxRows.forEach((rx) => {
        rx.items = byRx.get(rx.id || rx._local_id) || [];
      });
    }

    const dispensingRows = await dbQuery<any>(
      `SELECT d.* FROM dispensing_events d
       JOIN prescriptions p ON d.prescription_id = p.id OR d.prescription_id = p._local_id
       WHERE p.patient_id = ? AND d._deleted = 0 ${organizationId ? 'AND p.organization_id = ?' : ''}
       ORDER BY d.dispensed_at DESC`,
      [patientId, ...(organizationId ? [organizationId] : [])]
    );

    // Derive active medications list (recent 60 days)
    const sixtyDaysMs = Date.now() - 60 * 24 * 60 * 60 * 1000;
    const activeMedsMap = new Map<string, any>();

    for (const de of dispensingRows) {
      const dispensedTs = de.dispensed_at ? new Date(de.dispensed_at).getTime() : 0;
      if (dispensedTs >= sixtyDaysMs && !activeMedsMap.has(de.product_id)) {
        const med = await dbQueryOne<{ name?: string }>(
          'SELECT name FROM medicines WHERE (id = ? OR _local_id = ?)' + (organizationId ? ' AND organization_id = ?' : ''),
          [de.product_id, de.product_id, ...(organizationId ? [organizationId] : [])]
        );

        activeMedsMap.set(de.product_id, {
          medicineId: de.product_id,
          medicineName: med?.name || 'Unknown Product',
          lastDispensedAt: de.dispensed_at instanceof Date ? de.dispensed_at.toISOString() : de.dispensed_at,
          quantityDispensed: de.quantity_dispensed,
          sourceLabel: 'based on recorded dispensing history',
        });
      }
    }

    return {
      patientId,
      patientName: cust?.name || 'Patient',
      allergies: allergies as PatientAllergy[],
      prescriptions: rxRows as Prescription[],
      dispensingTimeline: dispensingRows as DispensingEvent[],
      activeMedications: Array.from(activeMedsMap.values()),
    };
  }
}
