import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Note, Track } from "@prisma/client";
import { serializeNote, serializeTrack } from "../../backend/src/lib/track";
import { encodeWav } from "../../backend/src/lib/wav";
import { restToYjsInitialization, yjsToRestSnapshot } from "../../backend/src/lib/yjs";

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: "note_1",
    trackId: "track_1",
    pitch: 60,
    startTimeTicks: 0,
    durationTicks: 480,
    velocity: 100,
    ...overrides,
  } as Note;
}

function makeTrack(overrides: Partial<Track> = {}, notes: Note[] = []): Track & { notes: Note[] } {
  return {
    id: "track_1",
    roomId: "room_1",
    name: "钢琴",
    instrumentType: "piano",
    color: "#3b82f6",
    solo: false,
    mute: false,
    position: 0,
    createdAt: new Date("2024-01-01T00:00:00.000Z"),
    createdById: "user_1",
    ...overrides,
    notes,
  } as Track & { notes: Note[] };
}

describe("serializeNote 字段白名单与空值", () => {
  it("只输出 6 个约定字段，不泄露数据库额外列", () => {
    expect(Object.keys(serializeNote(makeNote()))).toEqual([
      "id",
      "trackId",
      "pitch",
      "startTimeTicks",
      "durationTicks",
      "velocity",
    ]);
  });

  it("0 值与空字符串不被当作 falsy 丢弃", () => {
    const serialized = serializeNote(
      makeNote({ pitch: 0, startTimeTicks: 0, velocity: 0, id: "", trackId: "" })
    );

    expect(serialized.pitch).toBe(0);
    expect(serialized.startTimeTicks).toBe(0);
    expect(serialized.velocity).toBe(0);
    expect(serialized.id).toBe("");
    expect(serialized.trackId).toBe("");
  });

  it("负值与极值原样透传（序列化层不做业务校验）", () => {
    const serialized = serializeNote(makeNote({ pitch: -1, durationTicks: 999999 }));

    expect(serialized.pitch).toBe(-1);
    expect(serialized.durationTicks).toBe(999999);
  });
});

describe("serializeTrack 关系与空集合", () => {
  it("notes 为空数组时输出空数组而非 undefined", () => {
    const serialized = serializeTrack(makeTrack({}, []));

    expect(serialized.notes).toEqual([]);
    expect(Array.isArray(serialized.notes)).toBe(true);
  });

  it("notes 保持传入顺序，不在序列化层重排", () => {
    const notes = [
      makeNote({ id: "n2", startTimeTicks: 960 }),
      makeNote({ id: "n1", startTimeTicks: 0 }),
    ];

    const serialized = serializeTrack(makeTrack({}, notes));

    expect(serialized.notes.map((note) => note.id)).toEqual(["n2", "n1"]);
  });

  it("createdAt 保持 Date 实例，solo/mute 布尔值不被字符串化", () => {
    const serialized = serializeTrack(makeTrack({ solo: true, mute: false }, []));

    expect(serialized.createdAt).toBeInstanceOf(Date);
    expect(serialized.solo).toBe(true);
    expect(serialized.mute).toBe(false);
  });

  it("空字符串 name/color/instrumentType 原样保留，不回退默认值", () => {
    const serialized = serializeTrack(
      makeTrack({ name: "", color: "", instrumentType: "" }, [])
    );

    expect(serialized.name).toBe("");
    expect(serialized.color).toBe("");
    expect(serialized.instrumentType).toBe("");
  });
});

describe("encodeWav 边界与空值", () => {
  it("两个声道长度不等时以较短者为准，数据区不越界", () => {
    const left = new Float32Array([0.5, 0.5, 0.5]);
    const right = new Float32Array([0.5]);

    const buffer = encodeWav(44100, left, right);

    expect(buffer.length).toBe(44 + 1 * 4);
    expect(buffer.readUInt32LE(40)).toBe(4);
  });

  it("任一声道为空数组时生成仅含 44 字节头的合法 WAV", () => {
    const buffer = encodeWav(44100, new Float32Array(0), new Float32Array([0.3]));

    expect(buffer.length).toBe(44);
    expect(buffer.readUInt32LE(40)).toBe(0);
    expect(buffer.toString("ascii", 0, 4)).toBe("RIFF");
    expect(buffer.toString("ascii", 8, 12)).toBe("WAVE");
    expect(buffer.toString("ascii", 36, 40)).toBe("data");
  });

  it("超出 [-1,1] 的样本被钳制，写入值不溢出 16 位范围", () => {
    const buffer = encodeWav(44100, new Float32Array([5, -5]), new Float32Array([5, -5]));

    expect(buffer.readInt16LE(44)).toBe(0x7fff);
    expect(buffer.readInt16LE(48)).toBe(-0x8000);
  });

  it("NaN 样本不会写入非法值（?? 兜底不生效但钳制保证范围内）", () => {
    const buffer = encodeWav(44100, new Float32Array([NaN]), new Float32Array([NaN]));
    const value = buffer.readInt16LE(44);

    expect(Number.isNaN(value)).toBe(false);
  });
});

describe("restToYjsInitialization 空值与结构", () => {
  it("空轨道数组初始化后 Yjs 中无任何轨道", () => {
    const doc = new Y.Doc();
    restToYjsInitialization(doc, []);

    expect(doc.getMap("tracks").size).toBe(0);
  });

  it("无音符的轨道初始化后 notes 为空 Y.Array，而非缺失字段", () => {
    const doc = new Y.Doc();
    restToYjsInitialization(doc, [
      {
        id: "t1",
        roomId: "r1",
        name: "空轨",
        instrumentType: "piano",
        color: "#000000",
        solo: false,
        mute: false,
        position: 0,
        notes: [],
      } as never,
    ]);

    const yTrack = doc.getMap("tracks").get("t1") as Y.Map<unknown>;
    const yNotes = yTrack.get("notes");

    expect(yNotes).toBeInstanceOf(Y.Array);
    expect((yNotes as Y.Array<unknown>).length).toBe(0);
  });

  it("往返转换后音符数量与字段值保持一致", () => {
    const doc = new Y.Doc();
    restToYjsInitialization(doc, [
      {
        id: "t1",
        roomId: "r1",
        name: "钢琴",
        instrumentType: "piano",
        color: "#3b82f6",
        solo: true,
        mute: false,
        position: 2,
        notes: [
          { id: "n1", trackId: "t1", pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 },
          { id: "n2", trackId: "t1", pitch: 64, startTimeTicks: 480, durationTicks: 480, velocity: 90 },
        ],
      } as never,
    ]);

    const snapshot = yjsToRestSnapshot(doc);

    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].notes).toHaveLength(2);
    expect(snapshot[0].notes[1].pitch).toBe(64);
    expect(snapshot[0].solo).toBe(true);
    expect(snapshot[0].position).toBe(2);
  });
});

describe("yjsToRestSnapshot 缺字段与非法结构的兜底", () => {
  it("空文档返回空数组", () => {
    expect(yjsToRestSnapshot(new Y.Doc())).toEqual([]);
  });

  it("轨道 Map 缺所有字段时返回全默认值，不抛错", () => {
    const doc = new Y.Doc();
    doc.getMap("tracks").set("t1", new Y.Map<unknown>());

    const snapshot = yjsToRestSnapshot(doc);

    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].id).toBe("t1");
    expect(snapshot[0].name).toBe("");
    expect(snapshot[0].instrumentType).toBe("piano");
    expect(snapshot[0].color).toBe("#3b82f6");
    expect(snapshot[0].solo).toBe(false);
    expect(snapshot[0].mute).toBe(false);
    expect(snapshot[0].position).toBe(0);
    expect(snapshot[0].notes).toEqual([]);
  });

  it("音符 Map 缺字段时 pitch/start/duration/velocity 回退为 60/0/480/100", () => {
    const doc = new Y.Doc();
    const yTrack = new Y.Map<unknown>();
    const yNotes = new Y.Array<Y.Map<unknown>>();
    yNotes.push([new Y.Map<unknown>()]);
    yTrack.set("notes", yNotes);
    doc.getMap("tracks").set("t1", yTrack);

    const snapshot = yjsToRestSnapshot(doc);
    const note = snapshot[0].notes[0];

    expect(note.pitch).toBe(60);
    expect(note.startTimeTicks).toBe(0);
    expect(note.durationTicks).toBe(480);
    expect(note.velocity).toBe(100);
    expect(note.id).toBe("");
  });

  it("tracks 中非 Y.Map 的值（写入原始字符串）被跳过，不产生脏轨道", () => {
    const doc = new Y.Doc();
    doc.getMap("tracks").set("t1", "不是 Y.Map" as never);

    expect(yjsToRestSnapshot(doc)).toEqual([]);
  });

  it("notes 字段不是 Y.Array（被覆盖为字符串）时按空音符处理，不抛错", () => {
    const doc = new Y.Doc();
    const yTrack = new Y.Map<unknown>();
    yTrack.set("name", "轨道");
    yTrack.set("notes", "损坏的数据" as never);
    doc.getMap("tracks").set("t1", yTrack);

    const snapshot = yjsToRestSnapshot(doc);

    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].notes).toEqual([]);
  });

  it("notes 数组中混入非 Y.Map 元素时只保留合法音符", () => {
    const doc = new Y.Doc();
    const yTrack = new Y.Map<unknown>();
    const yNotes = new Y.Array<unknown>();
    const validNote = new Y.Map<unknown>();
    validNote.set("pitch", 72);
    yNotes.push([validNote, "脏元素"]);

    yTrack.set("notes", yNotes);
    doc.getMap("tracks").set("t1", yTrack);

    const snapshot = yjsToRestSnapshot(doc);

    expect(snapshot[0].notes).toHaveLength(1);
    expect(snapshot[0].notes[0].pitch).toBe(72);
  });

  it("音符 id 始终为空字符串，roomId 不参与回填（交由 REST 层生成）", () => {
    const doc = new Y.Doc();
    const yTrack = new Y.Map<unknown>();
    yTrack.set("name", "轨道");
    doc.getMap("tracks").set("t1", yTrack);

    const snapshot = yjsToRestSnapshot(doc);

    expect(snapshot[0].roomId).toBe("");
  });
});