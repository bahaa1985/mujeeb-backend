import { Prisma } from '@prisma/client';
import { prismaClient } from '../../utils/prisma-adapter';
import {
  createInventoryItem,
  getInventoryCountByPharmacyId,
  getInventoryDashboardMetrics,
  getInventoryItemByDrugCode,
  getInventoryPage,
  updateInventoryItem,
  type InventoryCreateData,
  type InventoryUpdateData,
} from './inventory.service';
import { logAndNotify } from '../logs/log.service';
import {
  completeInventoryItemsWithGemini,
  InventoryCompletionError,
  validateInventoryCompletionItems,
} from './inventory-ai.service';
import type { Request, Response } from 'express';

// Extend Express Request type to include `user` set by authentication middleware
declare global {
  namespace Express {
    interface Request {
      user?: any;
    }
  }
}
const serializeInventory=(inventory:any)=>{
  return{
    ...inventory,
    id: inventory.id?.toString(),
    pharmacy_id: Number(inventory.pharmacy_id),
    price: inventory.price !== null ? parseFloat(String(inventory.price)) : null,
    units_count: inventory.units_count !== null ? parseFloat(String(inventory.units_count)) : null,
    quantity: inventory.quantity !== null ? parseFloat(String(inventory.quantity)) : null,
  }
}

const parseOptionalNumber = (value: unknown, field: string): number | null => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(String(value).replace(',', '.'));
  if (!Number.isFinite(parsed)) throw new InventoryCompletionError(`${field} must be a finite number`, 400);
  return parsed;
};

const normalizeUploadRow = (row: unknown, index: number) => {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new InventoryCompletionError(`rows[${index}] must be an object`, 400);
  }
  const source = row as Record<string, unknown>;
  const rawCode = source.drug_code !== undefined && source.drug_code !== null && source.drug_code !== ''
    ? source.drug_code
    : source.code;
  if (rawCode !== undefined && rawCode !== null && typeof rawCode !== 'string' && typeof rawCode !== 'number') {
    throw new InventoryCompletionError(`rows[${index}].code must be a string or number`, 400);
  }
  const drug_code = rawCode === undefined || rawCode === null ? null : String(rawCode).trim() || null;
  const price = parseOptionalNumber(source.price, `rows[${index}].price`);
  const units_count = parseOptionalNumber(source.units_count, `rows[${index}].units_count`);
  const quantity = parseOptionalNumber(source.quantity, `rows[${index}].quantity`);
  const ar_name = source.ar_name ?? source.a_name;
  const en_name = source.en_name ?? source.e_name;
  const active_material = source.active_material ?? source.active;
  const stringValue = (value: unknown, field: string) => {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new InventoryCompletionError(`rows[${index}].${field} must be a string`, 400);
    }
    return String(value).trim() || null;
  };

  return {
    drug_code,
    ar_name: stringValue(ar_name, 'ar_name'),
    en_name: stringValue(en_name, 'en_name'),
    price,
    units_count,
    quantity: quantity !== null && quantity > 0 ? 1 : 0,
    active_material: stringValue(active_material, 'active_material'),
    dosage_form: stringValue(source.dosage_form, 'dosage_form'),
    drug_type: stringValue(source.drug_type ?? source.type ?? source.unit, 'drug_type'),
  };
};

const completeItemsInParallel = async (
  items: Parameters<typeof completeInventoryItemsWithGemini>[0],
) => {
  const batchSize = 25;
  const maxConcurrentBatches = 4;
  const results: Awaited<ReturnType<typeof completeInventoryItemsWithGemini>> = [];
  for (let start = 0; start < items.length; start += batchSize * maxConcurrentBatches) {
    const batches = Array.from({ length: maxConcurrentBatches }, (_, index) =>
      items.slice(start + index * batchSize, start + (index + 1) * batchSize),
    ).filter(batch => batch.length > 0);
    const completedBatches = await Promise.all(batches.map(batch => completeInventoryItemsWithGemini(batch)));
    results.push(...completedBatches.flat());
  }
  return results;
};
// interface DrugCardEntry {
//   a_name?: string;
//   e_name?: string;
//   dosage_form: string;
// }

// Upload and process inventory file
export const uploadInventory = async (req: any, res: any) => {
  try {
    // Mode 1: JSON payload from frontend after it performs validation and fuzzy matching
    if (req.body && Array.isArray((req.body as any).rows)) {
      const body: any = req.body;
      const pharmacyId = Number(req.user?.role_id) === 1
        ? Number(body.pharmacy_id || req.user?.pharmacy_id)
        : Number(req.user?.pharmacy_id);
      if (!pharmacyId) {
        return res.status(400).json({ success: false, message: 'pharmacy_id not provided' });
      }

      if (body.rows.length === 0) {
        return res.status(400).json({ success: false, message: 'No rows provided' });
      }
      if (body.rows.length > 1000) {
        return res.status(400).json({ success: false, message: 'A maximum of 1000 rows can be uploaded at once' });
      }

      const rows = (body.rows as unknown[]).map((row, index) => normalizeUploadRow(row, index));
      const inventoryExists = await getInventoryCountByPharmacyId(pharmacyId) > 0;
      const existingByCode = new Map<string, { id: bigint }>();
      if (inventoryExists) {
        const codes = [...new Set(rows.map(row => row.drug_code).filter((code): code is string => Boolean(code)))];
        if (codes.length) {
          const existing = await prismaClient.inventory.findMany({
            where: { pharmacy_id: pharmacyId, drug_code: { in: codes } },
            select: { id: true, drug_code: true },
          });
          existing.forEach(item => {
            if (item.drug_code) existingByCode.set(item.drug_code, { id: item.id });
          });
        }
      }

      const updatesById = new Map<string, { id: bigint; price: number | null; quantity: number }>();
      const newRows: typeof rows = [];
      for (const [index, row] of rows.entries()) {
        const existingItem = row.drug_code ? existingByCode.get(row.drug_code) : undefined;
        if (existingItem) {
          updatesById.set(String(existingItem.id), {
            id: existingItem.id,
            price: row.price,
            quantity: row.quantity,
          });
        } else {
          if (inventoryExists && row.drug_code && !row.ar_name && !row.en_name) {
            throw new InventoryCompletionError(
              `rows[${index}].drug_code did not match an inventory item; refusing to insert a code-only row`,
              400,
            );
          }
          if (!row.ar_name && !row.en_name && !row.drug_code) {
            throw new InventoryCompletionError(
              'A product name or drug code is required for a new item',
              400,
            );
          }
          newRows.push(row);
        }
      }

      const completionItems = newRows.flatMap((row, index) => {
        const requiresCompletion = !row.ar_name
          || !row.en_name
          || !row.dosage_form
          || row.units_count === null
          || !row.active_material;
        return requiresCompletion ? [{
          index,
          drug_code: row.drug_code,
          ar_name: row.ar_name,
          en_name: row.en_name,
          dosage_form: row.dosage_form,
          units_count: row.units_count,
          active_material: row.active_material,
        }] : [];
      });
      const completionResults = completionItems.length
        ? await completeItemsInParallel(completionItems)
        : [];
      const completionByIndex = new Map(completionResults.map(result => [result.index, result]));
      const rowsToInsert = newRows.map((row, index) => {
        const completed = completionByIndex.get(index);
        return {
          pharmacy_id: pharmacyId,
          drug_code: row.drug_code,
          ar_name: row.ar_name || completed?.ar_name || null,
          en_name: row.en_name || completed?.en_name || null,
          price: row.price,
          units_count: row.units_count ?? completed?.units_count ?? null,
          quantity: row.quantity,
          active_material: row.active_material || completed?.active_material || null,
          dosage_form: row.dosage_form || completed?.dosage_form || null,
          drug_type: row.drug_type,
        };
      });

      const updates = [...updatesById.values()];
      await prismaClient.$transaction(
        async transaction => {
          if (updates.length) {
            const values = Prisma.join(updates.map(item => Prisma.sql`
              (${item.id}::bigint, ${item.price}::numeric, ${item.quantity}::double precision)
            `));
            await transaction.$executeRaw(Prisma.sql`
              UPDATE "inventory" AS inventory
              SET "price" = updates."price", "quantity" = updates."quantity"
              FROM (VALUES ${values}) AS updates("id", "price", "quantity")
              WHERE inventory."id" = updates."id"
                AND inventory."pharmacy_id" = ${pharmacyId}
            `);
          }
          if (rowsToInsert.length) {
            await transaction.inventory.createMany({ data: rowsToInsert });
          }
        },
        { maxWait: 10_000, timeout: 30_000 },
      );

      logAndNotify({
        userId: req.user?.id ,
        pharmacyId: pharmacyId,
        action: "INVENTORY_UPDATED",
        username: req.user?.username || "System",
        metadata: { inserted: rowsToInsert.length, updated: updatesById.size },
        notify: body.notify !== false,
      }).catch(e => console.error(e));

      return res.json({
        success: true,
        message: 'Inventory saved successfully',
        inserted: rowsToInsert.length,
        updated: updatesById.size,
      });
    }

    // If we reached here, the request did not include the expected `rows` array
    return res.status(400).json({ success: false, message: 'Invalid request payload: expected `rows` array in body' });
  }
    catch (dbError: any) {
    if (dbError instanceof InventoryCompletionError) {
      return res.status(dbError.statusCode).json({ success: false, message: dbError.message });
    }
    console.error("NAME:", dbError?.name);
    console.error("MESSAGE:", dbError?.message);
    console.error("STACK:", dbError?.stack);
    logAndNotify({
      userId: req.user?.id ,
      pharmacyId: req.user?.pharmacy_id,
      action: "APP_ERROR",
      metadata: { error: dbError.message, context: "uploadInventory" }
    }).catch(e => console.error(e));
    return res.status(500).json({ success: false, message: 'Failed to save inventory', error: String(dbError) });
  }

}

export const completeMissingInventoryItems = async (req: Request, res: Response) => {
  try {
    const items = validateInventoryCompletionItems(req.body?.items);
    const results = await completeItemsInParallel(items);
    return res.status(200).json({ items: results });
  } catch (error) {
    if (error instanceof InventoryCompletionError) {
      return res.status(error.statusCode).json({ message: error.message });
    }

    console.error('Unexpected inventory AI completion error:', error);
    return res.status(502).json({ message: 'AI inventory completion failed' });
  }
};

export const createInventoryItemController = async (req: Request, res: Response) => {
  const pharmacyId = Number(req.user?.pharmacy_id);
  if (!Number.isInteger(pharmacyId) || pharmacyId <= 0) {
    return res.status(401).json({ message: 'Unauthorized' });
  }

  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ message: 'A valid inventory item is required' });
  }
  const allowedFields = [
    'en_name', 'ar_name', 'price', 'units_count', 'dosage_form',
    'drug_type', 'active_material', 'quantity',
  ] as const;
  const unsupportedFields = Object.keys(body).filter(
    field => !allowedFields.includes(field as typeof allowedFields[number]),
  );
  if (unsupportedFields.length) {
    return res.status(400).json({
      message: `Unsupported or immutable inventory fields: ${unsupportedFields.join(', ')}`,
    });
  }

  const data: InventoryCreateData = {};
  for (const field of allowedFields) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = body[field];
    if (field === 'price' || field === 'units_count') {
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
        return res.status(400).json({ message: `${field} must be a finite number or null` });
      }
      data[field] = value;
      continue;
    }
    if (field === 'quantity') {
      if (value !== 0 && value !== 1) {
        return res.status(400).json({ message: 'quantity must be 1 (available) or 0 (not available)' });
      }
      data.quantity = value;
      continue;
    }
    if (value !== null && typeof value !== 'string') {
      return res.status(400).json({ message: `${field} must be a string or null` });
    }
    data[field] = value === null ? null : value.trim() || null;
  }

  if (!data.ar_name && !data.en_name) {
    return res.status(400).json({ message: 'At least one inventory item name is required' });
  }
  data.quantity ??= 0;

  try {
    const item = await createInventoryItem(pharmacyId, data);
    logAndNotify({
      userId: req.user?.id,
      pharmacyId,
      action: 'INVENTORY_UPDATED',
      username: req.user?.username || 'System',
      metadata: { count: 1, inventoryId: String(item.id), operation: 'created' },
    }).catch(error => console.error(error));
    return res.status(201).json({
      success: true,
      message: 'Inventory item created successfully',
      data: serializeInventory(item),
    });
  } catch (error) {
    console.error('Error creating inventory item:', error);
    return res.status(500).json({ message: 'Failed to create inventory item' });
  }
};

export const getInventoryCountController = async (req: any, res: any) => {
  try {
    const pharmacyId = Number(req.user?.role_id) === 1
      ? Number(req.params.pharmacyId || req.user?.pharmacy_id)
      : Number(req.user?.pharmacy_id);
    if (!pharmacyId) return res.status(401).json({ message: 'Unauthorized' });
    const inventoryCount = await getInventoryCountByPharmacyId(Number(pharmacyId))
    res.status(200).json(inventoryCount)
  }
  catch (error) {
    res.status(500).json({ message: 'Error fetching inventory', error });
  }
}

export const getInventoryDashboardMetricsController = async (req: any, res: any) => {
  const pharmacyId = Number(req.user?.role_id) === 1
    ? Number(req.params.pharmacyId || req.user?.pharmacy_id)
    : Number(req.user?.pharmacy_id);
  if (!Number.isInteger(pharmacyId) || pharmacyId <= 0) {
    return res.status(400).json({ message: 'Valid pharmacy ID is required' });
  }

  try {
    const metrics = await getInventoryDashboardMetrics(pharmacyId);
    return res.status(200).json({
      ...metrics,
      lastInventoryUpload: metrics.lastInventoryUpload?.toISOString() ?? null,
    });
  } catch (error) {
    console.error('Error fetching inventory dashboard metrics:', error);
    return res.status(500).json({ message: 'Error fetching inventory dashboard metrics' });
  }
};

export const getInventoryListController = async (req: any, res: any) => {
  try {
    const pharmacyId = Number(req.user?.pharmacy_id);
    if (!Number.isInteger(pharmacyId) || pharmacyId <= 0) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const page = req.query.page === undefined ? 1 : Number(req.query.page);
    const requestedLimit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    const stock = req.query.stock === undefined ? 'all' : String(req.query.stock);
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(requestedLimit) || requestedLimit < 1) {
      return res.status(400).json({ message: 'Page and limit must be positive integers' });
    }
    if (stock !== 'all' && stock !== 'in' && stock !== 'out') {
      return res.status(400).json({ message: 'Stock filter must be all, in, or out' });
    }

    const result = await getInventoryPage(
      pharmacyId,
      page,
      Math.min(requestedLimit, 100),
      typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '',
      stock,
    );
    return res.status(200).json({
      ...result,
      data: result.data.map(serializeInventory),
    });
  } catch (error) {
    console.error('Error fetching inventory list:', error);
    return res.status(500).json({ message: 'Error fetching inventory' });
  }
};

export const getInventoryItemByDrugCodeController = async (req: Request, res: Response) => {
  const pharmacyId = Number(req.user?.pharmacy_id);
  if (!Number.isInteger(pharmacyId) || pharmacyId <= 0) {
    return res.status(401).json({ message: 'Unauthorized' });
  }

  const drugCode = typeof req.query.drug_code === 'string' ? req.query.drug_code.trim() : '';
  if (!drugCode || drugCode.length > 100) {
    return res.status(400).json({ message: 'A drug code of 1 to 100 characters is required' });
  }

  try {
    const item = await getInventoryItemByDrugCode(pharmacyId, drugCode);
    return res.status(200).json({ data: item ? serializeInventory(item) : null });
  } catch (error) {
    console.error('Error searching inventory by drug code:', error);
    return res.status(500).json({ message: 'Error searching inventory by drug code' });
  }
};

const inventoryUpdateFields = [
  'en_name',
  'ar_name',
  'price',
  'units_count',
  'dosage_form',
  'drug_type',
  'active_material',
  'quantity',
] as const;

export const updateInventoryItemController = async (req: any, res: any) => {
  const pharmacyId = Number(req.user?.pharmacy_id);
  if (!Number.isInteger(pharmacyId) || pharmacyId <= 0) {
    return res.status(401).json({ message: 'Unauthorized' });
  }

  const idText = String(req.params.id ?? '');
  if (!/^\d{1,19}$/.test(idText)) {
    return res.status(400).json({ message: 'Inventory item id must be a positive integer' });
  }
  const inventoryId = BigInt(idText);
  if (inventoryId <= 0n || inventoryId > 9223372036854775807n) {
    return res.status(400).json({ message: 'Inventory item id must be a positive integer' });
  }

  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ message: 'A valid inventory update body is required' });
  }

  const unsupportedFields = Object.keys(body).filter(
    (field) => !inventoryUpdateFields.includes(field as typeof inventoryUpdateFields[number]),
  );
  if (unsupportedFields.length) {
    return res.status(400).json({
      message: `Unsupported or immutable inventory fields: ${unsupportedFields.join(', ')}`,
    });
  }

  const updates: InventoryUpdateData = {};
  for (const field of inventoryUpdateFields) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = body[field];

    if (field === 'price' || field === 'units_count') {
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
        return res.status(400).json({ message: `${field} must be a finite number or null` });
      }
      updates[field] = value;
      continue;
    }

    if (field === 'quantity') {
      if (value !== 0 && value !== 1) {
        return res.status(400).json({ message: 'quantity must be 1 (available) or 0 (not available)' });
      }
      updates.quantity = value;
      continue;
    }

    if (value !== null && typeof value !== 'string') {
      return res.status(400).json({ message: `${field} must be a string or null` });
    }
    updates[field] = value === null ? null : value.trim() || null;
  }

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ message: 'At least one editable inventory field is required' });
  }

  try {
    const updatedInventory = await updateInventoryItem(inventoryId, pharmacyId, updates);
    if (!updatedInventory) {
      return res.status(404).json({ message: 'Inventory item not found' });
    }

    logAndNotify({
      userId: req.user?.id,
      pharmacyId,
      action: 'INVENTORY_UPDATED',
      username: req.user?.username || 'System',
      metadata: { count: 1, inventoryId: idText, updatedFields: Object.keys(updates) },
    }).catch((error) => console.error(error));

    return res.status(200).json({
      success: true,
      message: 'Inventory item updated successfully',
      data: serializeInventory(updatedInventory),
    });
  } catch (error) {
    console.error('Error updating inventory item:', error);
    logAndNotify({
      userId: req.user?.id,
      pharmacyId,
      action: 'APP_ERROR',
      metadata: { error: error instanceof Error ? error.message : String(error), context: 'updateInventoryItem' },
    }).catch((logError) => console.error(logError));
    return res.status(500).json({ message: 'Failed to update inventory item' });
  }
};