import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const testDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        // 测试从根目录直接引用 Prisma 类型时，复用 backend 已生成的 client
        find: /^@prisma\/client$/,
        replacement: path.resolve(testDir, "../backend/node_modules/@prisma/client"),
      },
      {
        // 根目录未安装 jsonwebtoken，用例复用 backend 的依赖签发测试令牌
        find: /^jsonwebtoken$/,
        replacement: path.resolve(testDir, "../backend/node_modules/jsonwebtoken"),
      },
      {
        // 根目录未安装 yjs，DB 层用例复用 backend 的依赖构造 CRDT 快照
        find: /^yjs$/,
        replacement: path.resolve(testDir, "../backend/node_modules/yjs"),
      },
      {
        // 根目录未安装 zod，公共函数用例复用 backend 的依赖校验 schema
        find: /^zod$/,
        replacement: path.resolve(testDir, "../backend/node_modules/zod"),
      },
      {
        // 前端源码使用 "@/..." 路径别名，单测共用同一套 vite alias
        find: /^@\/(.*)$/,
        replacement: path.resolve(testDir, "../frontend/src/$1"),
      },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/setup.ts"],
    // SQLite 单文件不能被多个测试进程并发写入，顺序执行
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});