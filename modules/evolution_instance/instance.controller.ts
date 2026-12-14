import { createEvolutionInstanceService, getPairingCodeEvolutionService, updateEvolutionInstanceStatusService, setWebhookEvolutionService, getConnectionStateService } from '../evolution_instance/instance.service'
import { prismaClient } from '../../utils/prisma-adapter'

import express from 'express'

export const EVOLUTION_INSTANCE_ROUTER = express.Router()

export const createInstanceController = async (req: any, res: any) => {
    const requesterRoleId = Number(req.user?.role_id)
    const user_id = Number(req.body.user_id ?? req.user?.id)
    const { instance_name } = req.body
    if (!Number.isInteger(user_id) || typeof instance_name !== 'string' || !instance_name.trim()) {
        return res.status(400).json({ message: 'Invalid instance details' })
    }
    const isPlatformAdmin = requesterRoleId === 1
    const isSelf = user_id === Number(req.user?.id)
    if (!isPlatformAdmin && !isSelf && requesterRoleId !== 2) {
        return res.status(403).json({ message: 'Forbidden' })
    }
    const user = isPlatformAdmin
        ? await prismaClient.users.findUnique({ where: { id: user_id } })
        : isSelf
            ? req.user
            : await prismaClient.users.findFirst({
                where: {
                    id: user_id,
                    pharmacy_id: Number(req.user?.pharmacy_id),
                    role_id: 3,
                },
            })
    const mobile = Number(req.user?.role_id) === 1 ? req.body.mobile || user?.mobile : user?.mobile
    if (!user || !mobile) {
        return res.status(400).json({ message: 'Invalid instance details' })
    }
    try {
        const result = await createEvolutionInstanceService(user_id,instance_name,mobile)
        await setWebhookEvolutionService(instance_name)
        res.status(201).json(result)
    } catch (error: any) {
        res.status(500).json({ message: "Error creating instance", error: error })
    }
}

export const getPairingCodeController = async (req: any, res: any) => {
    const { instance_name } = req.query
    if (typeof instance_name !== 'string' || !instance_name.trim()) {
        return res.status(400).json({ message: 'instance_name query parameter is required' })
    }

    const requesterId = Number(req.user?.id)
    if (!Number.isInteger(requesterId)) return res.status(403).json({ message: 'Forbidden' })

    const requester = await prismaClient.users.findUnique({
        where: { id: requesterId },
        select: { role_id: true, pharmacy_id: true },
    })
    if (!requester) return res.status(403).json({ message: 'Forbidden' })

    if (Number(requester.role_id) === 2) {
        const owner = await prismaClient.users.findFirst({
            where: { instance_name, pharmacy_id: requester.pharmacy_id },
            select: { id: true },
        })
        if (!owner) return res.status(403).json({ message: 'Forbidden' })
    } else if (Number(requester.role_id) !== 1) {
        return res.status(403).json({ message: 'Forbidden' })
    }

    try {
        const result = await getPairingCodeEvolutionService(instance_name)
        res.status(200).json(result)

    } catch (error: any) {
        res.status(500).json({ message: "Error getting pairing code", error: error.message })
    }
}

export const evolutionWebhookController = async (req: any, res: any) => {
    const { event, data } = req.body
    if (event === "CONNECTION_UPDATE" || event === "connection.update") {
        const { instance, state } = data
        // if (state === "open") {
            await updateEvolutionInstanceStatusService(instance, state)
        // } else if (state === "connecting") {
        //     await updateEvolutionInstanceStatusService(instance, "connecting")
        // } else if (state === "close" || state === "refused") {
        //     await updateEvolutionInstanceStatusService(instance, "close")
        // }
    }
    res.status(200).send("Webhook received")
}

export const getConnectionStateController = async (req: any, res: any) => {
    const { instance_name } = req.query
    if(!instance_name || typeof instance_name !== 'string' || instance_name === undefined || instance_name.trim() === '') {
        return res.status(400).json({ message: "instance_name query parameter is required and must be a string" })
    }
    const owner = await prismaClient.users.findFirst({
        where: {
            instance_name,
            ...(Number(req.user?.role_id) === 1 ? {} : { id: Number(req.user?.id), pharmacy_id: Number(req.user?.pharmacy_id) }),
        },
        select: { id: true },
    })
    if (!owner) return res.status(403).json({ message: 'Forbidden' })
    try {
        const state = await getConnectionStateService(instance_name as string)
        res.status(200).json({ state })
    }
    catch (error: any) {
        res.status(500).json({ message: "Error getting connection state", error: error.message })
    }
}

