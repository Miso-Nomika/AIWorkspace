// 프로젝트를 지울 때 Claude Code의 대화 기록을 지울 대상(폴더 위치)을 고른다 (순수 함수 — node로 직접 테스트 가능).

import type { Project } from "./types";

export interface ClaudeRecordsTarget {
  path: string;
  /** SSH 원격 프로젝트면 접속 정보의 id */
  hostId?: string;
}

/** 같은 폴더인지 비교하는 키: 구분자·끝 슬래시·대소문자 차이를 무시하고, 원격은 호스트를 함께 본다 */
function locationKey(location: NonNullable<Project["location"]>): string {
  const path = location.path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return `${location.remote?.hostId ?? "local"}|${path}`;
}

/**
 * 지울 프로젝트(id)의 Claude Code 기록 위치. 폴더가 없으면, 또는 아직 등록된 다른 프로젝트가 같은 폴더를 쓰면 null.
 * projects: 지우기 전의 프로젝트 목록 (지울 프로젝트 자신 포함).
 */
export function claudeRecordsTarget(projects: Project[], id: string): ClaudeRecordsTarget | null {
  const project = projects.find((p) => p.id === id);
  const location = project?.location;
  if (!location || !location.path.trim()) return null;
  const key = locationKey(location);
  if (projects.some((p) => p.id !== id && p.location?.path.trim() && locationKey(p.location) === key)) return null;
  return { path: location.path, ...(location.remote ? { hostId: location.remote.hostId } : {}) };
}
