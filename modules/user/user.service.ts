import { prismaClient } from "../../utils/prisma-adapter";
import bcrypt from 'bcrypt';
import { logAndNotify } from "../logs/log.service";

export type UserLimitErrorCode = 'USERS_LIMIT_EXCEEDED' | 'NO_ACTIVE_SUBSCRIPTION';

const USER_LIMIT_ERROR_MESSAGES: Record<UserLimitErrorCode, string> = {
    USERS_LIMIT_EXCEEDED: 'لقد وصلت للحد الأقصى لعدد المستخدمين النشطين في باقتك الحالية',
    NO_ACTIVE_SUBSCRIPTION: 'لا يوجد اشتراك نشط لهذه الصيدلية',
};

export class UserLimitError extends Error {
    constructor(public readonly code: UserLimitErrorCode) {
        super(USER_LIMIT_ERROR_MESSAGES[code]);
        this.name = 'UserLimitError';
    }
}

export const mapUserLimitError = (error: unknown): UserLimitError | null => {
    const pending: unknown[] = [error];
    const visited = new Set<object>();
    const details: string[] = [];

    while (pending.length > 0) {
        const current = pending.pop();
        if (typeof current === 'string') {
            details.push(current);
            continue;
        }
        if (typeof current !== 'object' || current === null || visited.has(current)) {
            continue;
        }

        visited.add(current);
        const record = current as Record<string, unknown>;
        for (const key of ['code', 'message']) {
            const value = record[key];
            if (typeof value === 'string') details.push(value);
        }
        for (const key of ['meta', 'cause', 'driverAdapterError', 'originalError']) {
            if (record[key] !== undefined) pending.push(record[key]);
        }
    }

    const detail = details.join(' ').toUpperCase();
    const isLimitError =
        detail.includes('P0001') ||
        detail.includes('P2010') ||
        detail.includes('USERS_LIMIT_EXCEEDED') ||
        detail.includes('NO_ACTIVE_SUBSCRIPTION');
    if (!isLimitError) return null;

    return new UserLimitError(
        detail.includes('NO_ACTIVE_SUBSCRIPTION')
            ? 'NO_ACTIVE_SUBSCRIPTION'
            : 'USERS_LIMIT_EXCEEDED',
    );
};

export const getUserLimitSnapshot = async (pharmacyId: number) => {
    const [activeUsersCount, subscription] = await Promise.all([
        prismaClient.users.count({
            where: { pharmacy_id: pharmacyId, is_active: true },
        }),
        prismaClient.subscriptions.findFirst({
            where: { pharmacy_id: pharmacyId, subscription_state: 'ACTIVE' },
            orderBy: [{ subscription_start: 'desc' }, { id: 'desc' }],
            select: { plans: { select: { max_users: true } } },
        }),
    ]);

    return {
        activeUsersCount,
        maxUsers: subscription?.plans.max_users ?? 0,
    };
};

export const createUserService = async (username: string, password:string, mobile:string,
    role_id: number, pharmacy_id: number,avatar:string) => {
        try{
            const saltRounds=10
            const hashedPassword:string = await bcrypt.hash(password,saltRounds)
            const newUser = await prismaClient.users.create({
                data:{
                    username, password:hashedPassword, mobile, role_id, pharmacy_id,avatar
                }
            })

            logAndNotify({
                userId: newUser.id,
                pharmacyId: newUser.pharmacy_id,
                action: "CREATE_NEW_USER",
                username: newUser.username || "",
                metadata: { role_id: role_id.toString() }
            })

            return newUser
        }
        catch(error: any){ 
            const userLimitError = mapUserLimitError(error);
            if (userLimitError) throw userLimitError;
            console.error("Error creating user:", error)
            logAndNotify({
                userId: 0,
                    action: "APP_ERROR",
                    pharmacyId: pharmacy_id,
                    metadata: { error_title: "Error creating user", error: error.message, stack: error.stack, context: "createUserService" }
            }).catch(e => console.error(e));
            throw error
        }
    }

export const updateUserService = async (userId: number, updateData: any, pharmacyId?: number) => {
    try {
        if (updateData.password?.length >=8) {
            const saltRounds = 10;
            updateData.password = await bcrypt.hash(updateData.password as string, saltRounds);
        }
        const updatedUser = await prismaClient.users.update({
            where: { id: Number(userId), ...(pharmacyId ? { pharmacy_id: pharmacyId } : {}) },
            data: updateData,
        });
        return updatedUser;
        } catch (error: any) {
        const userLimitError = mapUserLimitError(error);
        if (userLimitError) throw userLimitError;
        console.error("Error updating user:", error);
        logAndNotify({
            userId: userId,
                action: "APP_ERROR",
                pharmacyId: null,
                metadata: { error_title: "Error updating user", error: error.message, stack: error.stack, context: "updateUserService" }
        }).catch(e => console.error(e));
        throw error;
    }
}

export const getAllUsersService = async (pharmacyId:number)=>{
    // console.log("get all users")
    try{
        const users = await prismaClient.users.findMany({
            where:{pharmacy_id:pharmacyId}
        })
        return users
    }
    catch(error: any){
        console.error("Error fetching users:", error)
        logAndNotify({
            userId: 0,
            pharmacyId: pharmacyId,
                action: "APP_ERROR",
                metadata: { error_title: "Error fetching users", error: error.message, stack: error.stack, context: "getAllUsersService" }
        }).catch(e => console.error(e));
        throw error
    }
}

export const deactivateUserService = async (userId: number, pharmacyId?: number) => {
    try{
        const user = await prismaClient.users.update({
            where: { id: Number(userId), ...(pharmacyId ? { pharmacy_id: pharmacyId } : {}) },
            data:{is_active:false}
        })
        return user
    }
    catch(error: any){
        console.error("Error deactivating users:", error)
        logAndNotify({
            userId: userId,
            pharmacyId: null,
            action: "APP_ERROR",
            metadata: { error_title: "Error deactivating user", error: error.message, stack: error.stack, context: "deactivateUserService" }
        }).catch(e => console.error(e));
        throw error
    }
}

export const updateUserFCMTokenService = async(userId:number,fcmToken:string)=>{
    try{
        // هنجيب بيانات المستخدم الأول عشان نتأكد إن التوكن مش متسجل قبل كده
    const user = await prismaClient.users.findUnique({
      where: { id: userId },
      select: { fcm_token: true }
    });
    // لو التوكن موجود بالفعل في المصفوفة، مش محتاجين نضيفه تاني
    if (!user?.fcm_token.includes(fcmToken)) {
      await prismaClient.users.update({
        where: { id: userId },
        data: { 
          fcm_token: {
            push: fcmToken // بنضيف التوكن الجديد على التوكنز القديمة
          } 
        }
      });
    }
    return user
        }
    catch(error: any){
        // console.log("Error updating fcm token",error)
        logAndNotify({
            userId: userId,
            pharmacyId: null,
            action: "APP_ERROR",
            metadata: { error_title: "Error updating notification token", error: error.message, stack: error.stack, context: "updateUserFCMTokenService" }
        }).catch(e => console.error(e));
        throw error
    }
}
