import { ExtractedCandidate } from '../../domain/prescriptionTypes';

export interface ExtractionResult {
  prescriptionNumberCandidate?: string;
  doctorNameCandidate?: string;
  doctorRegistrationCandidate?: string;
  prescribedAtCandidate?: string;
  candidateLines: ExtractedCandidate[];
  overallConfidence: number;
  ocrStatus: 'PATTERN_FALLBACK_ONLY' | 'DISABLED_NO_OCR_PROVIDER';
  providerNote: string;
  isVerifiedTruth: false; // Always false — OCR Safety Rule: output is never verified truth until pharmacist confirms
}

export class PrescriptionExtractionService {
  /**
   * Conceptual extraction boundary.
   * Parses structured candidate line items from supplied raw OCR text.
   * Does not run autonomous image/PDF OCR without an external OCR provider configured.
   */
  static extractCandidates(params: {
    rawDocumentText?: string;
    documentUrl?: string;
    mimeType?: string;
  }): ExtractionResult {
    const rawText = params.rawDocumentText || '';

    // If raw text is provided, perform basic pattern parsing
    const candidateLines: ExtractedCandidate[] = [];

    if (rawText.length > 0) {
      const lines = rawText.split('\n').filter((l) => l.trim().length > 0);
      lines.forEach((lineText) => {
        const clean = lineText.trim();
        if (clean.toLowerCase().startsWith('rx:') || clean.toLowerCase().startsWith('tab') || clean.toLowerCase().startsWith('cap') || clean.toLowerCase().startsWith('syrup')) {
          candidateLines.push({
            raw_text: clean,
            prescribed_name: clean,
            confidence: 0.5,
          });
        }
      });
    }

    const hasRawText = rawText.trim().length > 0;
    return {
      candidateLines,
      overallConfidence: candidateLines.length ? 0.5 : 0,
      ocrStatus: hasRawText ? 'PATTERN_FALLBACK_ONLY' : 'DISABLED_NO_OCR_PROVIDER',
      providerNote: hasRawText
        ? 'Parsed text patterns from supplied rawDocumentText; external prescription image/PDF OCR provider is not configured.'
        : 'External prescription OCR provider is not configured; enter items manually for pharmacist verification.',
      isVerifiedTruth: false, // Critical OCR Safety Rule compliance
    };
  }
}
