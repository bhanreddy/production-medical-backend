import { dbQuery, dbQueryOne, dbMutate } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { PatientAllergy, SafetyWarningEvent, SubstitutionEvent, SubstitutionPolicy } from '../../domain/prescriptionTypes';
import { v4 as uuidv4 } from 'uuid';

export class PatientAllergyService {
  static async recordAllergy(params: {
    organizationId: string;
    patientId: string;
    allergen: string;
    allergenType?: 'INGREDIENT' | 'DRUG_CLASS' | 'FOOD' | 'OTHER';
    reactionText?: string;
    severity?: 'MILD' | 'MODERATE' | 'SEVERE' | 'ANAPHYLAXIS';
    recordedBy?: string;
    source?: string;
  }): Promise<PatientAllergy> {
    const patient = await dbQueryOne(
      `SELECT id FROM customers WHERE (id = ? OR _local_id = ?) AND _deleted = 0
         AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?)) OR clinic_id = ?)`,
      [params.patientId, params.patientId, params.organizationId, params.organizationId, params.organizationId]
    );
    if (!patient) {
      throw new AppError(404, 'Patient not found in organization', 'PATIENT_NOT_FOUND');
    }

    const id = uuidv4();
    const record = await dbMutate({
      table: 'patient_allergies',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: params.organizationId,
        patient_id: params.patientId,
        allergen: params.allergen.trim(),
        allergen_type: params.allergenType || 'INGREDIENT',
        reaction_text: params.reactionText || null,
        severity: params.severity || 'MODERATE',
        recorded_by: params.recordedBy || null,
        source: params.source || 'MANUAL_ENTRY',
        active: 1,
        created_at: new Date().toISOString(),
      },
    });

    return record as PatientAllergy;
  }

  static async getPatientAllergies(patientId: string, organizationId?: string): Promise<PatientAllergy[]> {
    const rows = await dbQuery<PatientAllergy>(
      'SELECT * FROM patient_allergies WHERE patient_id = ? AND active = 1 AND _deleted = 0' + (organizationId ? ' AND organization_id = ?' : ''),
      [patientId, ...(organizationId ? [organizationId] : [])]
    );
    return rows;
  }

  static async checkAllergyMatch(params: {
    patientId: string;
    organizationId?: string;
    medicineName: string;
    composition?: string | null;
  }): Promise<{ hasMatch: boolean; matchedAllergen?: string; warningMessage?: string }> {
    const allergies = await this.getPatientAllergies(params.patientId, params.organizationId);
    if (allergies.length === 0) {
      return { hasMatch: false };
    }

    const medText = `${params.medicineName} ${params.composition || ''}`.toUpperCase();

    for (const alg of allergies) {
      const target = alg.allergen.toUpperCase().trim();
      if (target.length > 0 && medText.includes(target)) {
        return {
          hasMatch: true,
          matchedAllergen: alg.allergen,
          warningMessage: `Recorded allergy match — pharmacist review required: Patient has recorded allergy to '${alg.allergen}'`,
        };
      }
    }

    return { hasMatch: false };
  }
}

export class DuplicateIngredientGuard {
  static checkDuplicateIngredients(params: {
    cartItems: Array<{ medicineName: string; composition?: string | null }>;
  }): { hasDuplicate: boolean; duplicateIngredient?: string; warningMessage?: string } {
    const ingredientCounts = new Map<string, number>();

    params.cartItems.forEach((item) => {
      const comp = item.composition || item.medicineName;
      if (comp) {
        // Split by standard delimiters and strip numerical strengths (e.g. 650mg, 500 mg)
        const parts = comp
          .replace(/\d+\s*(mg|g|mcg|ml|iu|vial|ampoule|tablets?)/gi, '')
          .split(/[+/,\-]/)
          .map((p) => p.trim().toUpperCase())
          .filter((p) => p.length > 2);

        parts.forEach((ing) => {
          ingredientCounts.set(ing, (ingredientCounts.get(ing) || 0) + 1);
        });
      }
    });

    for (const [ing, count] of ingredientCounts.entries()) {
      if (count > 1) {
        return {
          hasDuplicate: true,
          duplicateIngredient: ing,
          warningMessage: `Potential duplicate active ingredient: '${ing}' is present in multiple cart items`,
        };
      }
    }

    return { hasDuplicate: false };
  }
}

export interface DrugKnowledgeProvider {
  status: 'DISABLED_NO_KNOWLEDGE_PROVIDER' | 'ENABLED';
  getInteractions(params: { productIds: string[] }): any[];
}

export interface ClinicalSafetyAssessment {
  providerStatus: 'DISABLED_NO_KNOWLEDGE_PROVIDER' | 'ENABLED';
  providerNote: string;
  allergyWarnings: Array<{ medicineName: string; matchedAllergen: string; warningMessage: string }>;
  duplicateIngredientWarning: { hasDuplicate: boolean; duplicateIngredient?: string; warningMessage?: string };
  drugInteractions: any[];
}

export class DefaultDrugKnowledgeProvider implements DrugKnowledgeProvider {
  status: 'DISABLED_NO_KNOWLEDGE_PROVIDER' = 'DISABLED_NO_KNOWLEDGE_PROVIDER';

  getInteractions(): any[] {
    // Complies with Trusted Knowledge Source Rule: Returns empty interactions list when no external provider is configured
    return [];
  }

  async evaluateClinicalSafety(params: {
    organizationId: string;
    patientId?: string | null;
    cartItems: Array<{ medicineId?: string; medicineName: string; composition?: string | null }>;
  }): Promise<ClinicalSafetyAssessment> {
    const allergyWarnings: Array<{ medicineName: string; matchedAllergen: string; warningMessage: string }> = [];
    if (params.patientId) {
      for (const item of params.cartItems) {
        const match = await PatientAllergyService.checkAllergyMatch({
          patientId: params.patientId,
          organizationId: params.organizationId,
          medicineName: item.medicineName,
          composition: item.composition,
        });
        if (match.hasMatch && match.matchedAllergen && match.warningMessage) {
          allergyWarnings.push({
            medicineName: item.medicineName,
            matchedAllergen: match.matchedAllergen,
            warningMessage: match.warningMessage,
          });
        }
      }
    }

    const duplicateIngredientWarning = DuplicateIngredientGuard.checkDuplicateIngredients({
      cartItems: params.cartItems,
    });

    return {
      providerStatus: this.status,
      providerNote: 'External drug-drug interaction knowledge base is not configured; interaction screening was not performed.',
      allergyWarnings,
      duplicateIngredientWarning,
      drugInteractions: this.getInteractions(),
    };
  }
}

export class SubstitutionEngine {
  static evaluateSubstitution(params: {
    prescribedProductId?: string | null;
    dispensedProductId: string;
    substitutionAllowedOnRx: boolean;
  }): { isSubstitution: boolean; policyStatus: SubstitutionPolicy } {
    const { prescribedProductId, dispensedProductId, substitutionAllowedOnRx } = params;

    if (!prescribedProductId || prescribedProductId === dispensedProductId) {
      return { isSubstitution: false, policyStatus: 'ALLOWED' };
    }

    if (!substitutionAllowedOnRx) {
      return { isSubstitution: true, policyStatus: 'NOT_ALLOWED' };
    }

    return { isSubstitution: true, policyStatus: 'PHARMACIST_APPROVAL_REQUIRED' };
  }

  static async recordSubstitution(params: {
    organizationId: string;
    prescriptionId: string;
    prescriptionItemId: string;
    saleId?: string | null;
    prescribedProductId?: string | null;
    prescribedName: string;
    dispensedProductId: string;
    dispensedName: string;
    substitutedBy: string;
    reason: string;
    customerConfirmed?: boolean;
    doctorConfirmed?: boolean;
  }): Promise<SubstitutionEvent> {
    const rx = await dbQueryOne<{ organization_id?: string }>(
      'SELECT organization_id FROM prescriptions WHERE (id = ? OR _local_id = ?) AND _deleted = 0',
      [params.prescriptionId, params.prescriptionId]
    );
    if (rx && rx.organization_id && rx.organization_id !== params.organizationId) {
      throw new AppError(404, 'Prescription not found', 'RX_NOT_FOUND');
    }

    const id = uuidv4();
    const record = await dbMutate({
      table: 'substitution_events',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: params.organizationId,
        prescription_id: params.prescriptionId,
        prescription_item_id: params.prescriptionItemId,
        sale_id: params.saleId || null,
        prescribed_product_id: params.prescribedProductId || null,
        prescribed_name: params.prescribedName,
        dispensed_product_id: params.dispensedProductId,
        dispensed_name: params.dispensedName,
        substituted_by: params.substitutedBy,
        reason: params.reason,
        customer_confirmed: params.customerConfirmed ? 1 : 0,
        doctor_confirmed: params.doctorConfirmed ? 1 : 0,
        created_at: new Date().toISOString(),
      },
    });

    return record as SubstitutionEvent;
  }
}
