import { prismaClient } from "../../utils/prisma-adapter";
import { logAndNotify } from "../logs/log.service";

export type InventoryUpdateData = {
    en_name?: string | null;
    ar_name?: string | null;
    price?: number | null;
    units_count?: number | null;
    dosage_form?: string | null;
    drug_type?: string | null;
    active_material?: string | null;
    quantity?: number;
};

export type InventoryCreateData = InventoryUpdateData;

export const getInventoryCountByPharmacyId= async(pharmacyId:number)=>{
    try{
        return await prismaClient.inventory.count({
            where:{
                pharmacy_id : pharmacyId
            }
        })
    }
    catch(error: any){
    console.error('Error fetching inventory count:', error);
    logAndNotify({
        userId: 0,
        pharmacyId: pharmacyId,
        action: "APP_ERROR",
        metadata: { error_title: "Error fetching inventory count", error: error.message, stack: error.stack, context: "getInventoryCountByPharmacyId" }
    }).catch(e => console.error(e));
    throw error;
    }
}

export const getInventoryDashboardMetrics = async (pharmacyId: number) => {
    try {
        const [outOfStockCount, inventoryLogs] = await Promise.all([
            prismaClient.inventory.count({
                where: {
                    pharmacy_id: pharmacyId,
                    quantity: { lte: 0 },
                },
            }),
            prismaClient.system_log.findMany({
                where: {
                    pharmacy_id: pharmacyId,
                    action: "INVENTORY_UPDATED",
                },
                select: { created_at: true, metadata: true },
                orderBy: { created_at: "desc" },
                take: 100,
            }),
        ]);
        const latestUpload = inventoryLogs.find(({ metadata }) =>
            metadata !== null &&
            typeof metadata === "object" &&
            !Array.isArray(metadata) &&
            ("inserted" in metadata || "updated" in metadata),
        );

        return {
            outOfStockCount,
            lastInventoryUpload: latestUpload?.created_at ?? null,
        };
    } catch (error: any) {
        console.error("Error fetching inventory dashboard metrics:", error);
        logAndNotify({
            userId: 0,
            pharmacyId,
            action: "APP_ERROR",
            metadata: {
                error_title: "Error fetching inventory dashboard metrics",
                error: error.message,
                stack: error.stack,
                context: "getInventoryDashboardMetrics",
            },
        }).catch(e => console.error(e));
        throw error;
    }
};

export const getInventoryPage = async (
    pharmacyId: number,
    page: number,
    limit: number,
    search: string,
    stock: "in" | "out" | "all",
) => {
    const where = {
        pharmacy_id: pharmacyId,
        ...(search
            ? {
                OR: [
                    { en_name: { startsWith: search, mode: "insensitive" as const } },
                    { ar_name: { startsWith: search, mode: "insensitive" as const } },
                    { active_material: { startsWith: search, mode: "insensitive" as const } },
                ],
            }
            : {}),
        ...(stock === "in" ? { quantity: { gt: 0 } } : {}),
        ...(stock === "out" ? { quantity: { lte: 0 } } : {}),
    };
    const skip = (page - 1) * limit;
    const [items, total] = await Promise.all([
        prismaClient.inventory.findMany({
            where,
            orderBy: [{ en_name: "asc" }, { ar_name: "asc" }],
            skip,
            take: limit,
        }),
        prismaClient.inventory.count({ where }),
    ]);

    return {
        data: items,
        meta: {
            total,
            page,
            limit,
            lastPage: Math.max(1, Math.ceil(total / limit)),
        },
    };
};

export const getInventoryItemByDrugCode = async (
    pharmacyId: number,
    drugCode: string,
) => {
    return prismaClient.inventory.findFirst({
        where: {
            pharmacy_id: pharmacyId,
            drug_code: drugCode,
        },
    });
};

export const updateInventoryItem = async (
    id: bigint,
    pharmacyId: number,
    data: InventoryUpdateData,
) => {
    const item = await prismaClient.inventory.findFirst({
        where: { id, pharmacy_id: pharmacyId },
        select: { id: true },
    });
    if (!item) return null;

    return prismaClient.inventory.update({
        where: { id: item.id },
        data,
    });
};

export const createInventoryItem = async (
    pharmacyId: number,
    data: InventoryCreateData,
) => {
    return prismaClient.inventory.create({
        data: {
            ...data,
            pharmacy_id: pharmacyId,
        },
    });
};