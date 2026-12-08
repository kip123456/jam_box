import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { BusinessError } from "../lib/errors";

/** 提交异步任务，立即返回任务记录（状态 pending） */
export async function submitJob(type: string, payload?: unknown) {
  return prisma.job.create({
    data: {
      type,
      payload: payload === undefined ? undefined : (payload as Prisma.InputJsonValue),
    },
  });
}

/** 按 id 查询任务，不存在时抛出 404 业务错误 */
export async function getJob(jobId: string) {
  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job) {
    throw new BusinessError("任务不存在", 404);
  }
  return job;
}

/**
 * 按 id 查询带归属校验的任务：任务不存在、类型不匹配或发起人不是当前用户时，
 * 统一抛出 404「任务不存在」，避免通过 jobId 探测他人任务是否存在。
 */
export async function getOwnedJob(jobId: string, type: string, ownerId: string) {
  const job = await prisma.job.findUnique({ where: { id: jobId } });
  const payload = job?.payload as { userId?: string } | null;
  if (!job || job.type !== type || payload?.userId !== ownerId) {
    throw new BusinessError("任务不存在", 404);
  }
  return job;
}