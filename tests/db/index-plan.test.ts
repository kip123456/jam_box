import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createApp } from "../../backend/src/index";
import prisma from "../../backend/src/lib/prisma";

const request = supertest(createApp());
const AUTH_BASE = "/api/v1/auth";
const ROOMS = "/api/v1/rooms";
const TRACKS = "/api/v1/tracks";

const OWNER = { username: "idx_owner", password: "Passw0rd123" };

interface PlanRow {
  id: number;
  parent: number;
  notused: number;
  detail: string;
}

/**
 * 取某条 SELECT 的查询计划文本。SQLite 的 EXPLAIN QUERY PLAN 会返回多行，
 * detail 里包含 "USING INDEX xxx" / "SCAN xxx" 等关键信息。
 */
async function explainQuery(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await prisma.$queryRawUnsafe<PlanRow[]>(
    `EXPLAIN QUERY PLAN ${sql}`,
    ...params
  );
  return rows.map((r) => r.detail).join(" | ");
}

/**
 * 断言查询计划命中索引。索引名来自 schema.prisma 的 @@index 声明。
 */
function expectUsesIndex(plan: string, indexName: string): void {
  expect(plan).toContain("USING");
  expect(plan).toContain(indexName);
  expect(plan.split(" | ").some((line) => line.includes(indexName))).toBe(true);
}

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

async function setupTrack() {
  const owner = await registerAndLogin(OWNER);
  const room = await request
    .post(ROOMS)
    .set(auth(owner.token))
    .send({ name: "索引测试房间", isPublic: true });
  const track = await request
    .post(`${ROOMS}/${room.body.data.id}/tracks`)
    .set(auth(owner.token))
    .send({ name: "钢琴", instrumentType: "piano" });
  return {
    owner,
    roomId: room.body.data.id as string,
    trackId: track.body.data.id as string,
    notesUrl: `${TRACKS}/${track.body.data.id}/notes`,
  };
}

beforeAll(async () => {
  await prisma.$connect();
});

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

describe("索引与查询计划", () => {
  it("Note 按 trackId 查询命中 Note_trackId_idx，未退化为全表扫描", async () => {
    const { trackId } = await setupTrack();

    const plan = await explainQuery(
      `SELECT id FROM Note WHERE trackId = ?`,
      [trackId]
    );

    expectUsesIndex(plan, "Note_trackId_idx");
    expect(plan).not.toContain("SCAN Note");
  });

  it("Track 按 roomId 查询命中 Track_roomId_idx", async () => {
    const { roomId } = await setupTrack();

    const plan = await explainQuery(
      `SELECT id FROM Track WHERE roomId = ?`,
      [roomId]
    );

    expectUsesIndex(plan, "Track_roomId_idx");
    expect(plan).not.toContain("SCAN Track");
  });

  it("Job 按 status 查询命中 Job_status_idx（worker 抢占依赖此索引）", async () => {
    const plan = await explainQuery(
      `SELECT id FROM Job WHERE status = ? ORDER BY createdAt ASC LIMIT 1`,
      ["pending"]
    );

    expectUsesIndex(plan, "Job_status_idx");
  });

  it("RoomMember 按 (roomId,userId) 复合条件命中 RoomMember_roomId_userId_key 唯一索引", async () => {
    const { roomId } = await setupTrack();

    const plan = await explainQuery(
      `SELECT id FROM RoomMember WHERE roomId = ? AND userId = ?`,
      [roomId, "some-user"]
    );

    expectUsesIndex(plan, "RoomMember_roomId_userId_key");
    expect(plan).not.toContain("SCAN RoomMember");
  });

  it("ShareLink 按 token 查询命中 ShareLink_token_key 唯一索引", async () => {
    const plan = await explainQuery(
      `SELECT id FROM ShareLink WHERE token = ?`,
      ["some-token"]
    );

    expectUsesIndex(plan, "ShareLink_token_key");
    expect(plan).not.toContain("SCAN ShareLink");
  });

  it("ShareLink 按 roomId 查询命中 ShareLink_roomId_idx", async () => {
    const { roomId } = await setupTrack();

    const plan = await explainQuery(
      `SELECT id FROM ShareLink WHERE roomId = ?`,
      [roomId]
    );

    expectUsesIndex(plan, "ShareLink_roomId_idx");
  });

  it("User 按 username 查询命中 User_username_key 唯一索引（登录路径）", async () => {
    const plan = await explainQuery(
      `SELECT id FROM User WHERE username = ?`,
      ["idx_owner"]
    );

    expectUsesIndex(plan, "User_username_key");
    expect(plan).not.toContain("SCAN User");
  });

  it("Room 按 roomNumber 查询命中 Room_roomNumber_key 唯一索引（房间号加入路径）", async () => {
    const plan = await explainQuery(
      `SELECT id FROM Room WHERE roomNumber = ?`,
      ["123456"]
    );

    expectUsesIndex(plan, "Room_roomNumber_key");
  });

  it("音符按轨道删除时命中 trackId 索引，避免全表扫描", async () => {
    const { trackId } = await setupTrack();

    const plan = await explainQuery(
      `DELETE FROM Note WHERE trackId = ?`,
      [trackId]
    );

    expect(plan).toContain("Note_trackId_idx");
  });
});

describe("慢查询防护：单房间大音量下的查询耗时", () => {
  it("单轨道 1000 音符时，按 trackId 读取全部音符的耗时低于阈值", async () => {
    const { owner, trackId, notesUrl } = await setupTrack();

    const batch = Array.from({ length: 1000 }, (_, i) => ({
      pitch: 60,
      startTimeTicks: i * 480,
      durationTicks: 480,
      velocity: 100,
    }));

    for (let i = 0; i < batch.length; i += 100) {
      const chunk = batch.slice(i, i + 100);
      const res = await request
        .post(`${notesUrl}/bulk`)
        .set(auth(owner.token))
        .send(chunk);
      expect(res.status).toBe(200);
    }

    expect(await prisma.note.count({ where: { trackId } })).toBe(1000);

    const start = performance.now();
    const rows = await prisma.note.findMany({ where: { trackId } });
    const elapsed = performance.now() - start;

    expect(rows).toHaveLength(1000);
    expect(elapsed).toBeLessThan(200);
  });

  it("100 个房间各 10 条音符时，按 trackId 点查不随数据量线性劣化", async () => {
    const owner = await registerAndLogin(OWNER);
    const targetTrackIds: string[] = [];

    for (let r = 0; r < 100; r += 1) {
      const room = await request
        .post(ROOMS)
        .set(auth(owner.token))
        .send({ name: `批量房间 ${r}`, isPublic: true });
      const roomId = room.body.data.id as string;
      const track = await request
        .post(`${ROOMS}/${roomId}/tracks`)
        .set(auth(owner.token))
        .send({ name: "钢琴", instrumentType: "piano" });
      const trackId = track.body.data.id as string;
      targetTrackIds.push(trackId);

      await request
        .post(`${TRACKS}/${trackId}/notes/bulk`)
        .set(auth(owner.token))
        .send(
          Array.from({ length: 10 }, (_, i) => ({
            pitch: 60,
            startTimeTicks: i * 480,
            durationTicks: 480,
            velocity: 100,
          }))
        );
    }

    expect(await prisma.track.count()).toBe(100);

    const start = performance.now();
    const rows = await prisma.note.findMany({
      where: { trackId: { in: targetTrackIds } },
    });
    const elapsed = performance.now() - start;

    expect(rows).toHaveLength(1000);
    expect(elapsed).toBeLessThan(300);
  });
});

describe("任务表状态过滤与抢占查询", () => {
  it("按 type+status 过滤任务的查询计划可用，结果正确", async () => {
    await prisma.job.create({ data: { type: "ai-compose", status: "pending" } });
    await prisma.job.create({ data: { type: "ai-compose", status: "success" } });
    await prisma.job.create({ data: { type: "export-audio", status: "pending" } });

    const found = await prisma.job.findMany({
      where: { type: "ai-compose", status: "pending" },
    });
    expect(found).toHaveLength(1);

    const plan = await explainQuery(
      `SELECT id FROM Job WHERE type = ? AND status = ?`,
      ["ai-compose", "pending"]
    );
    expect(plan).toContain("Job_status_idx");
  });

  it("按 pending 状态批量抢占（updateMany）是单条语句，count 与实际匹配数一致", async () => {
    await prisma.job.create({ data: { type: "test", status: "pending" } });
    await prisma.job.create({ data: { type: "test", status: "pending" } });
    await prisma.job.create({ data: { type: "test", status: "running" } });

    const claimed = await prisma.job.updateMany({
      where: { status: "pending" },
      data: { status: "running" },
    });

    expect(claimed.count).toBe(2);
    expect(await prisma.job.count({ where: { status: "running" } })).toBe(3);
  });
});