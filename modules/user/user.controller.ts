import {
    createUserService,
    updateUserService,
    getAllUsersService,
    deactivateUserService,
    updateUserFCMTokenService,
    getUserLimitSnapshot,
    UserLimitError,
} from "./user.service";
import { setAuthCookie } from "../../utils/jwt";

// Helper function to convert bigint to string for JSON serialization
const serializeUser = (user: any) => {
    const { password: _password, fcm_token: _fcmToken, ...safeUser } = user;
    return {
        ...safeUser,
        id: Number(user.id),
        role_id: Number(user.role_id),
        pharmacy_id: Number(user.pharmacy_id)
    }
}

const serializeUserWithLimits = (user: any, limits: Awaited<ReturnType<typeof getUserLimitSnapshot>>) => ({
    ...serializeUser(user),
    ...limits,
});

const syncAdminSession = (req: any, res: any, limits: Awaited<ReturnType<typeof getUserLimitSnapshot>>) => {
    if (Number(req.user?.role_id) === 2) {
        setAuthCookie(res, { ...req.user, ...limits });
    }
};

const sendMutationError = (res: any, error: unknown, fallbackMessage: string) => {
    if (error instanceof UserLimitError) {
        return res.status(403).json({ code: error.code, message: error.message });
    }
    return res.status(500).json({ message: fallbackMessage, error });
};

export const createUserController = async (req: any, res: any) => {
    const { username, password, mobile, role_id } = req.body
    const roleId = Number(role_id);
    if (role_id === undefined || role_id === null || role_id === '' || !Number.isInteger(roleId)) {
        return res.status(400).json({ message: 'Invalid role_id' });
    }
    const requesterRoleId = Number(req.user?.role_id);
    if (requesterRoleId === 3 || (requesterRoleId === 2 && roleId !== 3)) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    if (Number(req.user?.role_id) !== 1 && roleId === 1) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    const pharmacy_id = Number(req.user?.role_id) === 1
        ? Number(req.body.pharmacy_id || req.user?.pharmacy_id)
        : Number(req.user?.pharmacy_id)
    try {
        const newUser = await createUserService(username, password, mobile, roleId, pharmacy_id, "/public/avatar.png")
        const limits = await getUserLimitSnapshot(newUser.pharmacy_id);
        syncAdminSession(req, res, limits);
        res.status(201).json(serializeUserWithLimits(newUser, limits));
    }
    catch (error) {
        sendMutationError(res, error, "Error creating user");
    }
}

export const updateUserController = async (req: any, res: any) => {
    const { id } = req.params
    const { username, password, mobile, role_id, is_active, ai_mode, avatar } = req.body
    const roleId = role_id === undefined ? undefined : Number(role_id);
    if (role_id !== undefined && (role_id === null || role_id === '' || !Number.isInteger(roleId))) {
        return res.status(400).json({ message: 'Invalid role_id' });
    }
    const requesterRoleId = Number(req.user?.role_id);
    if (requesterRoleId === 3) {
        if (Number(id) !== Number(req.user?.id) || role_id !== undefined || is_active !== undefined || req.body.pharmacy_id !== undefined) {
            return res.status(403).json({ message: 'Forbidden' });
        }
    }
    const pharmacyId = Number(req.user?.role_id) === 1 ? undefined : Number(req.user?.pharmacy_id)
    const updateData: any = {}
    if (username) updateData.username = username
    if (password) updateData.password = password
    if (mobile) updateData.mobile = mobile
    if (role_id && (Number(req.user?.role_id) === 1 || roleId !== 1)) updateData.role_id = roleId
    if (Number(req.user?.role_id) === 1 && req.body.pharmacy_id) updateData.pharmacy_id = req.body.pharmacy_id
    if (ai_mode !== undefined && ai_mode !== null) {
        updateData.ai_mode = String(ai_mode).toLowerCase() === 'true';
    }
    if (is_active !== undefined && is_active !== null) {
        updateData.is_active = String(is_active).toLowerCase() === 'true';
    }
    if (avatar !== null) {
        updateData.avatar = avatar
    }
    try {
        const updatedUser = await updateUserService(id, updateData, pharmacyId)
        const limits = await getUserLimitSnapshot(updatedUser.pharmacy_id);
        syncAdminSession(req, res, limits);
        res.status(200).json(serializeUserWithLimits(updatedUser, limits));
    }
    catch (error) {
        sendMutationError(res, error, "Error updating user");
    }
}

export const getAllUsersController = async (req: any, res: any) => {
    if (Number(req.user?.role_id) === 3) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    const pharmacyId = Number(req.user?.role_id) === 1
        ? Number(req.params.pharmacyId || req.user?.pharmacy_id)
        : Number(req.user?.pharmacy_id)
    try {
        const users = await getAllUsersService(Number(pharmacyId))
        res.status(200).json(users.map(serializeUser))
    }
    catch (error) {
        res.status(500).json({ message: "Error fetching users", error })
    }
}

export const deactivateUserController = async (req: any, res: any) => {
    if (Number(req.user?.role_id) === 3) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    const { id } = req.params
    try {
        const pharmacyId = Number(req.user?.role_id) === 1 ? undefined : Number(req.user?.pharmacy_id)
        const deactivatedUser = await deactivateUserService(id, pharmacyId)
        const limits = await getUserLimitSnapshot(deactivatedUser.pharmacy_id);
        syncAdminSession(req, res, limits);
        res.status(200).json(serializeUserWithLimits(deactivatedUser, limits));
    }
    catch (error) {
        sendMutationError(res, error, "Error deactivating user");
    }
}

export const updateUserFCMTokenController = async (req: any, res: any) => {
    const { fcmToken } = req.body
    const userId = Number(req.user?.id)
    try {
        if (!userId || !fcmToken) {
            return res.status(400).json({ success: false, message: "Missing userId or fcmToken" });
        }
        const userToken = await updateUserFCMTokenService(userId, fcmToken);
        if (userToken) {
            res.status(200).json({ success: true, message: "FCM Token updated successfully" });
        }
    }
    catch (error) {
        res.status(500).json({ message: "Error updating fcm token" }, error)
    }
}