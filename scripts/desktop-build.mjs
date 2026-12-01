// 데스크톱 빌드(tauri build) 뒤 NSIS 설치 파일을 <프로젝트>/release/ 로 복사하고 옛 설치 파일은 지운다 (최신 하나만 남긴다).
// tauri build는 서명 키가 없으면 설치 파일을 만든 뒤에도 오류(.sig)로 끝나므로, 종료 코드가 아니라 설치 파일이 이번에 만들어졌는지로 판단한다.
// 번들은 src-tauri/target 에 그대로 둔다. (npm run desktop:build)

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const startedAt = Date.now();
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const nsisDir = join("src-tauri", "target", "release", "bundle", "nsis");
const releaseDir = "release";
const installerName = `AIWorkspace_${version}_x64-setup.exe`;

const build = spawnSync("npx", ["tauri", "build", ...process.argv.slice(2)], { stdio: "inherit", shell: true });

if (process.argv.includes("--no-bundle")) process.exit(build.status ?? 1); // 번들을 만들지 않는 빌드(점검용)는 그대로 둔다

const built = join(nsisDir, installerName);
const fresh = existsSync(built) && statSync(built).mtimeMs >= startedAt - 5000;
if (!fresh) {
  console.error(`[desktop-build] 이번 빌드의 설치 파일을 찾지 못했습니다: ${built}`);
  process.exit(build.status ?? 1);
}

mkdirSync(releaseDir, { recursive: true });
for (const name of readdirSync(releaseDir)) {
  if (/-setup\.exe(\.sig)?$/.test(name) && name !== installerName && name !== `${installerName}.sig`) rmSync(join(releaseDir, name), { force: true });
}
copyFileSync(built, join(releaseDir, installerName));
if (existsSync(`${built}.sig`)) copyFileSync(`${built}.sig`, join(releaseDir, `${installerName}.sig`));
console.log(`[desktop-build] ${join(releaseDir, installerName)} (옛 설치 파일은 지웠습니다)`);
if (build.status !== 0) console.log("[desktop-build] tauri build가 오류로 끝났지만 설치 파일은 만들어졌습니다 (서명 키 없음이면 무시해도 됩니다).");
process.exit(0);
