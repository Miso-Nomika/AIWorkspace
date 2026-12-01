// 공통 메모리 읽기·병합 (순수 함수, 외부 의존 없음 — node로 직접 테스트 가능)
// 공통 메모리는 분류 없는 글 한 덩어리 { text, updatedAt, updatedBy } 하나다. 동기화는 "나중에 쓴 쪽이 이김":
// updatedAt이 늦은 쪽이 이기고, 같으면 기기 ID가 큰 쪽(모든 PC에서 같은 결과).

import type { Memory } from "./types";

/** 공통 메모리 저장 형식 번호 (1 = 0.21.4 이하의 항목 배열 파일, 2 = { text, projects, … } 한 덩어리) */
export const MEMORY_SCHEMA = 2;

export const EMPTY_MEMORY: Memory = { text: "", projects: {}, updatedAt: "", updatedBy: "" };

/** 옛 형식(항목 배열)을 줄 목록 글 하나로 옮긴다: 활성 항목 내용을 줄 단위로 합치고 분류 머리글 없이 빈 줄은 뺀다. */
export function legacyToMemory(list: unknown[]): Memory {
  const lines: string[] = [];
  let updatedAt = "";
  let updatedBy = "";
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    if (typeof m.updatedAt === "string" && m.updatedAt > updatedAt) {
      updatedAt = m.updatedAt;
      updatedBy = typeof m.updatedBy === "string" ? m.updatedBy : "";
    }
    if (typeof m.deletedAt === "string" || typeof m.content !== "string") continue;
    for (const line of m.content.split("\n")) if (line.trim()) lines.push(line.trim());
  }
  return { text: lines.join("\n"), projects: {}, updatedAt, updatedBy };
}

/** 외부(저장 파일·다른 PC 파일)에서 온 값을 새 형식으로 검증·정규화한다. 옛 배열 형식이면 변환한다. 형식이 틀리면 null */
export function normalizeMemory(value: unknown): Memory | null {
  if (Array.isArray(value)) return legacyToMemory(value);
  if (!value || typeof value !== "object") return null;
  const m = value as Record<string, unknown>;
  if (typeof m.text !== "string") return null;
  const projects: Record<string, string> = {};
  if (m.projects && typeof m.projects === "object" && !Array.isArray(m.projects)) {
    for (const [name, value] of Object.entries(m.projects as Record<string, unknown>)) if (typeof value === "string" && value.trim()) projects[name] = value;
  }
  const result: Memory = { text: m.text, projects, updatedAt: typeof m.updatedAt === "string" ? m.updatedAt : "", updatedBy: typeof m.updatedBy === "string" ? m.updatedBy : "" };
  if (typeof m.schema === "number") result.schema = m.schema;
  return result;
}

/** 이 PC 메모리가 이 앱이 아는 형식보다 새것인지 (나중 버전이 쓴 것 — 이 앱은 읽기만 하고 덮어쓰지 않는다) */
export function isNewerSchema(memory: Memory): boolean {
  return typeof memory.schema === "number" && memory.schema > MEMORY_SCHEMA;
}

/** a가 b보다 나중에 쓴 것인지 (같은 시각이면 기기 ID가 큰 쪽) */
export function wins(a: Memory, b: Memory): boolean {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt;
  return a.updatedBy > b.updatedBy;
}

/** 여러 출처(이 PC, 다른 PC들) 중 가장 나중에 쓴 것 하나. 후보가 없으면 빈 메모리 */
export function newestMemory(list: Memory[]): Memory {
  let best: Memory | null = null;
  for (const item of list) if (!best || wins(item, best)) best = item;
  return best ?? EMPTY_MEMORY;
}

/** 내용이 같은지 */
export function sameMemory(a: Memory, b: Memory): boolean {
  return a.text === b.text && a.updatedAt === b.updatedAt && a.updatedBy === b.updatedBy && JSON.stringify(a.projects) === JSON.stringify(b.projects);
}
