import axios from 'axios';

export type InventoryCompletionItem = {
  index: number;
  drug_code?: string | null;
  ar_name: string | null;
  en_name: string | null;
  dosage_form: string | null;
  units_count: number | null;
  active_material: string | null;
};

export type InventoryCompletionResult = InventoryCompletionItem;

const MAX_BATCH_SIZE = 50;
const MAX_NAME_LENGTH = 300;
const MAX_DOSAGE_FORM_LENGTH = 100;

export class InventoryCompletionError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = 'InventoryCompletionError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const optionalString = (
  value: unknown,
  fieldName: string,
  maxLength: number,
): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new InventoryCompletionError(`${fieldName} must be a string no longer than ${maxLength} characters`, 400);
  }
  return value.trim() || null;
};

const optionalUnits = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new InventoryCompletionError('units_count must be a non-negative number or null', 400);
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new InventoryCompletionError('units_count must be a non-negative number or null', 400);
  }
  return parsed;
};

export const validateInventoryCompletionItems = (
  value: unknown,
  maxItems = MAX_BATCH_SIZE,
): InventoryCompletionItem[] => {
  if (!Array.isArray(value)) {
    throw new InventoryCompletionError('items must be an array', 400);
  }
  if (value.length === 0) {
    throw new InventoryCompletionError('items must contain at least one record', 400);
  }
  if (value.length > maxItems) {
    throw new InventoryCompletionError(`items cannot contain more than ${maxItems} records`, 400);
  }

  const seenIndexes = new Set<number>();
  return value.map((entry, position) => {
    if (!isRecord(entry) || !Number.isSafeInteger(entry.index) || (entry.index as number) < 0) {
      throw new InventoryCompletionError(`items[${position}].index must be a non-negative integer`, 400);
    }

    const index = entry.index as number;
    if (seenIndexes.has(index)) {
      throw new InventoryCompletionError(`Duplicate item index: ${index}`, 400);
    }
    seenIndexes.add(index);

    return {
      index,
      drug_code: optionalString(entry.drug_code, 'drug_code', 100),
      ar_name: optionalString(entry.ar_name, 'ar_name', MAX_NAME_LENGTH),
      en_name: optionalString(entry.en_name, 'en_name', MAX_NAME_LENGTH),
      dosage_form: optionalString(entry.dosage_form, 'dosage_form', MAX_DOSAGE_FORM_LENGTH),
      units_count: optionalUnits(entry.units_count),
      active_material: optionalString(entry.active_material, 'active_material', MAX_NAME_LENGTH)
    };
  });
};

const responseSchema = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      index: { type: 'INTEGER' },
      ar_name: { type: 'STRING', nullable: true },
      en_name: { type: 'STRING', nullable: true },
      dosage_form: { type: 'STRING', nullable: true },
      units_count: { type: 'NUMBER', nullable: true },
      active_material: {
        type: 'STRING',
        nullable: true,
        description: 'The generic active ingredient(s), not the brand name.',
      },
    },
    required: ['index', 'ar_name', 'en_name', 'dosage_form', 'units_count', 'active_material'],
  },
};

const parseCompletionResponse = (text: string, requestedItems: InventoryCompletionItem[]): InventoryCompletionResult[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InventoryCompletionError('Gemini returned invalid JSON', 502);
  }

  if (!Array.isArray(parsed) || parsed.length !== requestedItems.length) {
    throw new InventoryCompletionError('Gemini returned an incomplete or invalid result set', 502);
  }

  const requestedIndexes = new Set(requestedItems.map(item => item.index));
  const seenIndexes = new Set<number>();
  const requiredKeys = ['index', 'ar_name', 'en_name', 'dosage_form', 'units_count', 'active_material'];
  return parsed.map((entry, position) => {
    if (!isRecord(entry)
      || Object.keys(entry).length !== requiredKeys.length
      || requiredKeys.some(key => !Object.prototype.hasOwnProperty.call(entry, key))
      || !Number.isSafeInteger(entry.index)
      || !requestedIndexes.has(entry.index as number)
      || seenIndexes.has(entry.index as number)) {
      throw new InventoryCompletionError(`Gemini returned an invalid item at position ${position}`, 502);
    }

    const index = entry.index as number;
    seenIndexes.add(index);
    if (entry.units_count !== null
      && (typeof entry.units_count !== 'number' || !Number.isFinite(entry.units_count) || entry.units_count < 0)) {
      throw new InventoryCompletionError(`Gemini returned an invalid units_count at position ${position}`, 502);
    }
    const ar_name = optionalString(entry.ar_name, 'ar_name', MAX_NAME_LENGTH);
    const en_name = optionalString(entry.en_name, 'en_name', MAX_NAME_LENGTH);
    const dosage_form = optionalString(entry.dosage_form, 'dosage_form', MAX_DOSAGE_FORM_LENGTH);
    const units_count = entry.units_count === null
      ? null
      : optionalUnits(entry.units_count);
    const active_material = entry.active_material === null
      ? null
      : optionalString(entry.active_material, 'active_material', MAX_NAME_LENGTH);
    return { index, ar_name, en_name, dosage_form, units_count, active_material };
  });
};

const completeInventoryBatchWithGemini = async (
  items: InventoryCompletionItem[],
): Promise<InventoryCompletionResult[]> => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new InventoryCompletionError('AI completion is not configured', 503);
  }

  const model = process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
  const prompt = [
    'Complete pharmacy inventory products, including ar_name, en_name, dosage_form, units_count, and active_material. Use the product code as additional identification context when supplied.',
    'For active_material, identify the generic active ingredient(s) from a recognized medicine brand or generic name using your pharmaceutical knowledge; do not return the brand name as the active ingredient.',
    'Use the product name, strength, and dosage form together to distinguish products. Return the active ingredient when you can identify the product with high confidence.',
    'Do not invent an ingredient or infer one from dosage form alone. Return null only when the product identity or active ingredient is genuinely ambiguous or unknown.',
    'Preserve every supplied non-empty name, dosage form, units_count, and active_material exactly; only complete fields that are null or empty.',
    'Rely on your pharmaceutical database knowledge and standard commercial drug packaging specifications rather than blind text extraction or surface guessing.',
    'units_count represents the number of primary packaging units inside the box (such as the number of strips أشرطة, ampoules, bottles, or sachets), NOT the total count of individual tablets/capsules. Do not blindly copy a total pill count (e.g., "20 tablets") as units_count if the package contains multiple strips (e.g., 2 strips of 10).',
    'Return exactly one JSON object per input item, keep each index unchanged, and do not add commentary.',
    JSON.stringify(items),
  ].join('\n');

  let responseData: unknown;
  try {
    const response = await axios.post<any>(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema,
        },
      },
      {
        headers: { 'x-goog-api-key': apiKey },
        timeout: 20_000,
      },
    );
    responseData = response.data;
  } catch (error) {
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    console.error('Gemini request failed', { model, status });
    if (status === 404) {
      throw new InventoryCompletionError(
        `Gemini model "${model}" was not found or is unavailable for this API key. Set GEMINI_MODEL to a supported model.`,
        502,
      );
    }
    if (status === 401 || status === 403) {
      throw new InventoryCompletionError('Gemini rejected the API key or the key lacks API access', 502);
    }
    throw new InventoryCompletionError('Gemini inventory completion is currently unavailable', 502);
  }

  if (!isRecord(responseData) || !Array.isArray(responseData.candidates)) {
    throw new InventoryCompletionError('Gemini returned no completion candidates', 502);
  }
  const firstCandidate = responseData.candidates[0];
  if (!isRecord(firstCandidate) || !isRecord(firstCandidate.content) || !Array.isArray(firstCandidate.content.parts)) {
    throw new InventoryCompletionError('Gemini returned an invalid completion response', 502);
  }
  const textPart = firstCandidate.content.parts.find(
    (part: unknown) => isRecord(part) && typeof part.text === 'string',
  );
  if (!isRecord(textPart) || typeof textPart.text !== 'string') {
    throw new InventoryCompletionError('Gemini returned no structured completion text', 502);
  }

  return parseCompletionResponse(textPart.text, items);
};

export const completeInventoryItemsWithGemini = async (
  items: InventoryCompletionItem[],
): Promise<InventoryCompletionResult[]> => {
  const parallelBatchSize = 5;
  const batches = Array.from(
    { length: Math.ceil(items.length / parallelBatchSize) },
    (_, index) => items.slice(index * parallelBatchSize, (index + 1) * parallelBatchSize),
  );
  const results = await Promise.all(batches.map(batch => completeInventoryBatchWithGemini(batch)));
  return results.flat();
};
