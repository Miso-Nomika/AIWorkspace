"use client";

// 프로젝트별로 켠 스킬 보관함 스킬 이름. 이 PC에만 저장하고 동기화하지 않는다. 기본은 모두 꺼짐.

import { getStored, setStored, useStoredState } from "./storage";

const KEY = "skills-enabled";
type EnabledMap = Record<string, string[]>;

/** 뷰어에서 보관함 스킬 SKILL.md를 가리키는 가상 경로 (ProjectWorkspace가 skillsRead로 읽는다) */
const LIBRARY_SKILL_PREFIX = "스킬 보관함 · ";
const LIBRARY_SKILL_SUFFIX = "/SKILL.md";
export const librarySkillPath = (name: string) => `${LIBRARY_SKILL_PREFIX}${name}${LIBRARY_SKILL_SUFFIX}`;
export const librarySkillName = (path: string | null) =>
  path?.startsWith(LIBRARY_SKILL_PREFIX) && path.endsWith(LIBRARY_SKILL_SUFFIX) ? path.slice(LIBRARY_SKILL_PREFIX.length, -LIBRARY_SKILL_SUFFIX.length) : null;

export function enabledSkillsOf(projectId: string): string[] {
  return getStored<EnabledMap>(KEY, {})[projectId] ?? [];
}

export function useEnabledSkills(projectId: string) {
  const [map] = useStoredState<EnabledMap>(KEY, {});
  const enabled = map[projectId] ?? [];
  const toggle = (name: string) => {
    const current = getStored<EnabledMap>(KEY, {})[projectId] ?? [];
    const next = current.includes(name) ? current.filter((n) => n !== name) : [...current, name];
    setStored<EnabledMap>(KEY, { ...getStored<EnabledMap>(KEY, {}), [projectId]: next });
  };
  return { enabled, toggle };
}
