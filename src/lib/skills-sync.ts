"use client";

// 스킬 보관함 동기화 (데스크톱 전용): 동기화 폴더(sync.folder)가 있을 때만 Rust가 양방향으로 맞춘다.
// 시점: 앱 시작 한 번, 총괄 실행이 끝났을 때. 주기 타이머 없음.

import { desktop, isDesktop, type SkillInstallResult } from "./desktop";
import { getStored, whenStorageReady } from "./storage";
import type { SyncSettings } from "./memory-sync";

export async function syncSkillsNow(): Promise<void> {
  if (!isDesktop()) return;
  await whenStorageReady();
  const settings = getStored<Partial<SyncSettings>>("sync", {});
  if (!settings.folder) return;
  try {
    await desktop.skillsSync(settings.folder);
  } catch (error) {
    console.warn("[skills] 스킬 동기화를 건너뜁니다", error);
  }
  try {
    await desktop.mcpSync(settings.folder);
  } catch (error) {
    console.warn("[mcp] MCP 동기화를 건너뜁니다", error);
  }
}

/** GitHub 링크의 스킬을 보관함에 설치하고, 설치됐으면 Drive 동기화를 한 번 맞춘다. 결과(installed=false·hasScripts=true)면 스크립트 확인 뒤 allowScripts=true로 다시 부른다 */
export async function installSkillFromUrl(url: string, allowScripts: boolean): Promise<SkillInstallResult> {
  const result = await desktop.skillsInstallUrl(url, allowScripts);
  if (result.installed) await syncSkillsNow();
  return result;
}
