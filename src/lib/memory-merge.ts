// 공통 메모리 읽기·병합 (순수 함수, 외부 의존 없음 — node로 직접 테스트 가능)
// 공통 메모리는 분류 없는 글 한 덩어리 { text, updatedAt, updatedBy } 하나다. 동기화는 "나중에 쓴 쪽이 이김":
// updatedAt이 늦은 쪽이 이기고, 같으면 기기 ID가 큰 쪽(모든 PC에서 같은 결과).

import type { Memory } from "./types";

export const EMPTY_MEMORY: Memory = { text: "", updatedAt: "", updatedBy: "" };

/** 외부(저장 파일·다른 PC 파일)에서 온 값을 검증·정규화한다. 형식이 틀리면 null */
export function normalizeMemory(value: unknown): Memory | null {
  if (!value || typeof value !== "object") return null;
  const m = value as Record<string, unknown>;
  if (typeof m.text !== "string") return null;
  return { text: m.text, updatedAt: typeof m.updatedAt === "string" ? m.updatedAt : "", updatedBy: typeof m.updatedBy === "string" ? m.updatedBy : "" };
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
  return a.text === b.text && a.updatedAt === b.updatedAt && a.updatedBy === b.updatedBy;
}
