"use client";

// 프로젝트별로 이미지 생성 도구(Codex)를 켠 상태. 이 PC에만 저장하고 동기화하지 않는다. 기본은 꺼짐.

import { getStored, setStored, useStoredState } from "./storage";

const KEY = "image-gen-enabled";
type EnabledMap = Record<string, boolean>;

export function imageGenOf(projectId: string): boolean {
  return !!getStored<EnabledMap>(KEY, {})[projectId];
}

export function useImageGen(projectId: string) {
  const [map] = useStoredState<EnabledMap>(KEY, {});
  const enabled = !!map[projectId];
  const toggle = () => setStored<EnabledMap>(KEY, { ...getStored<EnabledMap>(KEY, {}), [projectId]: !imageGenOf(projectId) });
  return { enabled, toggle };
}
