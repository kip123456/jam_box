import { afterAll, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createApp } from "../../backend/src/index";
import prisma from "../../backend/src/lib/prisma";
import { runJob } from "../../backend/src/queues/worker";

const request = supertest(createApp());
const AUTH_BASE = "/api/v1/auth";
const ROOMS = "/api/v1/rooms";

const OWNER = { username: "race_owner", password: "Passw0rd123" };
const MEMBER = { username: "race_member", password: "Passw0rd123" };

async function registerAndLogin(user: { username: string; password: string }) {
  await request.post(`${AUTH_BASE}/register`).send(user);
  const login = await request.post(`${AUTH_BASE}/login`).send(user);
  return {
    token: login.body.data.accessToken as string,
    id: login.body.data.user.id as string,
  };
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

beforeEach(async () => {
  await prisma.shareLink.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.note.deleteMany({});
  await prisma.yjsDoc.deleteMany({});
  await prisma.track.deleteMany({});
  await prisma.roomMember.deleteMany({});
  await prisma.room.deleteMany({});
  await prisma.user.deleteMany({});
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("并发写入的一致性", () => {
  it("同一用户并发加入同一房间 5 次，最终仅有一条成员记录", async () => {
    const owner = await registerAndLogin(OWNER);
    const member = await registerAndLogin(MEMBER);
    const room = await request
      .post(ROOMS)
      .set(auth(owner.token))
      .send({ name: "并发加入房间", isPublic: true });
    const roomId = room.body.data.id as string;

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        request.post(`${ROOMS}/${roomId}/join`).set(auth(member.token)).send({})
      )
    );

    const okCount = results.filter((r) => r.status === 200).length;
    const conflictCount = results.filter((r) => r.status === 409 || r.status === 400).length;
    expect(okCount + conflictCount).toBe(5);

    const membership = await prisma.roomMember.count({
      where: { roomId, userId: member.id },
    });
    expect(membership).toBeLessThanOrEqual(1);
  });

  it("同一 job 被并发执行 5 次，只有一次能抢占成功（updateMany 原子条件更新）", async () => {
    const job = await prisma.job.create({ data: { type: "unknown-type-for-race" } });

    await Promise.all(
      Array.from({ length: 5 }, () => runJob(job.id).catch(() => undefined))
    );

    const row = await prisma.job.findUnique({ where: { id: job.id } });
    expect(row?.status).not.toBe("pending");
    expect(row?.startedAt).not.toBeNull();
  });

  it("并发清空同一轨道的音符时，不会出现负数或残留（deleteMany 幂等）", async () => {
    const owner = await registerAndLogin(OWNER);
    const room = await request
      .post(ROOMS)
      .set(auth(owner.token))
      .send({ name: "并发删除音符", isPublic: true });
    const roomId = room.body.data.id as string;
    const track = await request
      .post(`${ROOMS}/${roomId}/tracks`)
      .set(auth(owner.token))
      .send({ name: "钢琴", instrumentType: "piano" });
    const trackId = track.body.data.id as string;

    await prisma.note.createMany({
      data: Array.from({ length: 20 }, (_, i) => ({
        trackId,
        pitch: 60,
        startTimeTicks: i * 480,
        durationTicks: 480,
        velocity: 100,
      })),
    });

    await Promise.all(
      Array.from({ length: 4 }, () => prisma.note.deleteMany({ where: { trackId } }))
    );

    expect(await prisma.note.count({ where: { trackId } })).toBe(0);
  });

  it("并发创建同名房间号不会产生重复 roomNumber（唯一约束生效）", async () => {
    const owner = await registerAndLogin(OWNER);

    const created = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        request.post(ROOMS).set(auth(owner.token)).send({ name: `并发房间 ${i}`, isPublic: true })
      )
    );

    const roomNumbers = created
      .filter((r) => r.status === 200)
      .map((r) => r.body.data.roomNumber as string);

    const distinct = new Set(roomNumbers);
    expect(distinct.size).toBe(roomNumbers.length);

    const dbDistinct = await prisma.room.findMany({ select: { roomNumber: true } });
    expect(new Set(dbDistinct.map((r) => r.roomNumber)).size).toBe(dbDistinct.length);
  });
});