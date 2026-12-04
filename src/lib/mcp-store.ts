"use client";

// 프로젝트별로 켠 MCP 서버 이름. 이 PC에만 저장하고 동기화하지 않는다. 기본은 모두 꺼짐.

import { getStored, setStored, useStoredState } from "./storage";

const KEY = "mcp-enabled";
type EnabledMap = Record<string, string[]>;

export function enabledMcpOf(projectId: string): string[] {
  return getStored<EnabledMap>(KEY, {})[projectId] ?? [];
}

/** 이 프로젝트에서 켠 목록에 이름을 넣는다 (이미 있으면 그대로) */
export function enableMcp(projectId: string, names: string[]) {
  const all = getStored<EnabledMap>(KEY, {});
  const current = all[projectId] ?? [];
  setStored<EnabledMap>(KEY, { ...all, [projectId]: [...current, ...names.filter((n) => !current.includes(n))] });
}

/** 지침 칸 위 탭(기술문서·MCP) — 마지막에 본 탭을 앱 전체에서 하나만 기억한다 */
export type InstructionTab = "docs" | "mcp";
export function useInstructionTab() {
  const [stored, setValue] = useStoredState<InstructionTab>("instruction-tab", "docs");
  const tab: InstructionTab = stored === "mcp" ? "mcp" : "docs";
  return { tab, setTab: (next: InstructionTab) => setValue(next) };
}

export function useEnabledMcp(projectId: string) {
  const [map] = useStoredState<EnabledMap>(KEY, {});
  const enabled = map[projectId] ?? [];
  const toggle = (name: string) => {
    const current = getStored<EnabledMap>(KEY, {})[projectId] ?? [];
    const next = current.includes(name) ? current.filter((n) => n !== name) : [...current, name];
    setStored<EnabledMap>(KEY, { ...getStored<EnabledMap>(KEY, {}), [projectId]: next });
  };
  return { enabled, toggle };
}
