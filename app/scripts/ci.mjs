// Regression order from docs/design-improvement.md section 4. Each stage runs only if the
// previous one passed; a failure is never retried. Stages 3-5 use the temporary test database
// (apps/api/vitest.global-setup.ts) and stage 6 its own temporary database and ports
// (apps/e2e/support/stack.ts), so dev.db must be byte-identical afterwards.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const devDatabase = resolve(root, "apps/api/dev.db");
const pnpm = "corepack pnpm";

const stages = [
  {
    name: "1 정적 검사 (tsc, eslint)",
    commands: [`${pnpm} typecheck`, `${pnpm} lint`],
  },
  {
    name: "2 단위",
    commands: [
      `${pnpm} --filter @repo/api test:unit`,
      `${pnpm} --filter @repo/web test`,
    ],
  },
  {
    name: "3 API 통합: 기존 회귀",
    commands: [`${pnpm} --filter @repo/api test:regression`],
  },
  {
    name: "4 API 통합: 신규",
    commands: [`${pnpm} --filter @repo/api test:integration`],
  },
  { name: "5 소켓 경합", commands: [`${pnpm} --filter @repo/api test:race`] },
  {
    name: "6 E2E (Playwright, 두 브라우저)",
    commands: [`${pnpm} --filter @repo/e2e test:e2e`],
  },
];

const fingerprint = () =>
  existsSync(devDatabase)
    ? createHash("sha256").update(readFileSync(devDatabase)).digest("hex")
    : null;

const only = process.argv[2] ? Number(process.argv[2]) : null;
const before = fingerprint();
for (const stage of stages) {
  if (only !== null && !stage.name.startsWith(`${only} `)) continue;
  console.log(`\n=== ${stage.name} ===`);
  for (const command of stage.commands) {
    const result = spawnSync(command, {
      cwd: root,
      shell: true,
      stdio: "inherit",
    });
    if (result.status !== 0) {
      console.error(`\n단계 실패: ${stage.name}\n  ${command}`);
      process.exit(result.status ?? 1);
    }
  }
}
if (fingerprint() !== before) {
  console.error("\ndev.db가 테스트 중에 바뀌었습니다.");
  process.exit(1);
}
console.log("\n모든 단계 통과");
