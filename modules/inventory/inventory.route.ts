import { Router } from 'express';
// import multer from 'multer';
// import * as XLSX from 'xlsx';
import {
  completeMissingInventoryItems,
  createInventoryItemController,
  getInventoryCountController,
  getInventoryDashboardMetricsController,
  getInventoryItemByDrugCodeController,
  getInventoryListController,
  updateInventoryItemController,
  uploadInventory,
} from './inventory.controller';
import { authenticateToken } from '../../middleware/authenticateToken';
import { rateLimit } from 'express-rate-limit';

export const INVENTORY_ROUTER = Router();
INVENTORY_ROUTER.use(authenticateToken);
const uploadRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({
      error: 'Too many inventory upload attempts. Please try again when the 10-minute rate-limit window resets.',
    });
  },
});
const aiCompletionRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({
      message: 'Too many AI inventory completion requests. Please retry shortly.',
    });
  },
});
// const upload = multer({ storage: multer.memoryStorage() });

// Upload inventory file
// router.post('/upload', upload.single('file'), inventoryController.uploadInventory);
INVENTORY_ROUTER.post('/upload', uploadRateLimiter, uploadInventory);
INVENTORY_ROUTER.post('/complete-missing', aiCompletionRateLimiter, completeMissingInventoryItems);
INVENTORY_ROUTER.get('/dashboard-metrics', getInventoryDashboardMetricsController);
INVENTORY_ROUTER.get('/dashboard-metrics/:pharmacyId', getInventoryDashboardMetricsController);
INVENTORY_ROUTER.get('/search/drug-code', getInventoryItemByDrugCodeController);
INVENTORY_ROUTER.get('/', getInventoryListController);
INVENTORY_ROUTER.post('/', createInventoryItemController);
INVENTORY_ROUTER.patch('/update/:id', updateInventoryItemController);
INVENTORY_ROUTER.get('/pharmacy', getInventoryCountController);
INVENTORY_ROUTER.get('/pharmacy/:pharmacyId',getInventoryCountController);

// legacy: drugcard endpoint removed — frontend loads DrugCard.xlsx from public/