"use client";

// 공통 메모리 저장소 접근 (이 PC의 앱 데이터 `memories` 키 = { text, updatedAt, updatedBy } 하나).
// - 이 PC의 옛 형식(항목 배열)은 처음 읽을 때 줄 목록으로 옮기고 원본을 `memories-legacy` 키에 남긴다.
// - 저장하는 메모리에는 형식 번호(schema)를 넣는다. 다른 PC의 옛 형식 스냅샷은 덮어쓰기 후보에서 빼고,
//   더 새 형식(이 앱보다 높은 schema)은 후보에서 빼고 개수만 센다. 이 PC 것이 더 새 형식이면 읽기만 하고 쓰지 않는다.
// - 쓸 때는 "받아 온 뒤 쓰기": Drive 동기화 폴더가 있으면 최신본을 먼저 받아 이 PC 것보다 새것이면 그 위에 이번 변경을 다시 적용한 뒤 저장한다.
//   (동시에 두 PC에서 학습하면 나중에 쓴 쪽이 이긴다 — 알려진 한계)

import { desktop } from "./desktop";
import { applyLearnedMemory, type LearnedItem, type MemoryBody } from "./memory-core";
import { EMPTY_MEMORY, isNewerSchema, legacyToMemory, MEMORY_SCHEMA, newestMemory, normalizeMemory } from "./memory-merge";
import { getStored, setStored, whenStorageReady } from "./storage";
import type { Memory } from "./types";

/** 이 PC에 저장된 공통 메모리 (옛 형식이면 변환한 값 — 저장은 하지 않는다) */
export function readMemory(): Memory {
  return normalizeMemory(getStored<unknown>("memories", null)) ?? EMPTY_MEMORY;
}

/** 옛 항목 배열을 새 형식으로 한 번 옮긴다 (원본은 memories-legacy에 남긴다). 옮겼으면 true */
export function migrateMemoryStorage(): boolean {
  const raw = getStored<unknown>("memories", null);
  if (!Array.isArray(raw)) return false;
  if (getStored<unknown>("memories-legacy", null) === null) setStored("memories-legacy", raw);
  setStored("memories", { ...legacyToMemory(raw), schema: MEMORY_SCHEMA });
  return true;
}

/**
 * 동기화 폴더의 다른 PC 스냅샷에서 덮어쓰기 후보가 될 공통 메모리를 꺼낸다.
 * 옛 형식(memories 배열만 있거나 schema가 낮음)은 후보에서 뺀다 — 옛 PC가 새 PC의 내용을 덮어쓰지 못하게.
 * 앱이 아는 것보다 새 형식(schema가 큼)도 후보에서 빼고 newer로 센다.
 */
export function memoriesFromSnapshots(snapshots: unknown[]): { memories: Memory[]; newer: number } {
  const memories: Memory[] = [];
  let newer = 0;
  for (const s of snapshots) {
    if (!s || typeof s !== "object") continue;
    const snap = s as { memory?: unknown; schema?: unknown };
    if (typeof snap.schema === "number") {
      if (snap.schema > MEMORY_SCHEMA) {
        newer++;
        continue;
      }
      if (snap.schema < MEMORY_SCHEMA) continue;
    }
    if (snap.memory === undefined) continue;
    const memory = normalizeMemory(snap.memory);
    if (!memory || isNewerSchema(memory)) {
      if (memory) newer++;
      continue;
    }
    if (Array.isArray(snap.memory)) continue;
    memories.push(memory);
  }
  return { memories, newer };
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * 공통 메모리를 고친다. 저장 직전 Drive 최신본을 받아 와 이 PC 것보다 새것이면 그것을 기준으로 change를 적용한다.
 * change가 changed=0을 돌려주면 저장하지 않는다. 여러 호출은 차례대로 실행한다. 바뀐 항목 수를 돌려준다.
 */
export function updateMemory(change: (memory: MemoryBody) => MemoryBody & { changed: number }): Promise<number> {
  const run = async () => {
    await whenStorageReady();
    migrateMemoryStorage();
    const local = readMemory();
    const folder = getStored<{ folder?: string | null } | null>("sync", null)?.folder ?? null;
    const device = getStored<{ id: string } | null>("device", null)?.id ?? "web";
    if (isNewerSchema(local)) return 0;
    let base = local;
    if (folder) {
      try {
        base = newestMemory([local, ...memoriesFromSnapshots(await desktop.memorySyncPull(folder)).memories]);
      } catch {
        // 폴더에 닿지 않으면(오프라인) 이 PC 것을 기준으로 한다. 동기화가 켜지면 나중에 쓴 쪽이 이긴다.
      }
    }
    const { text, projects, changed } = change({ text: base.text, projects: base.projects });
    if (!changed) return 0;
    let now = new Date().toISOString();
    if (now <= base.updatedAt) now = new Date(Date.parse(base.updatedAt) + 1).toISOString();
    setStored<Memory>("memories", { text, projects, updatedAt: now, updatedBy: device, schema: MEMORY_SCHEMA });
    return changed;
  };
  const next = queue.then(run, run);
  queue = next.catch(() => 0);
  return next;
}

/** 학습 항목(add·replace·remove)을 공통 메모리에 반영한다. 바뀐 항목 수 */
export function learnMemory(items: LearnedItem[]): Promise<number> {
  if (!items.length) return Promise.resolve(0);
  return updateMemory((memory) => applyLearnedMemory(memory, items));
}

/** 저장 직전 기준이 되는 최신본: Drive 동기화 폴더가 있으면 최신본을 받아 이 PC 것과 비교해 나중에 쓴 쪽, 없거나 닿지 않으면 이 PC 것 */
export async function latestMemory(): Promise<Memory> {
  await whenStorageReady();
  migrateMemoryStorage();
  const local = readMemory();
  const folder = getStored<{ folder?: string | null } | null>("sync", null)?.folder ?? null;
  if (!folder) return local;
  try {
    return newestMemory([local, ...memoriesFromSnapshots(await desktop.memorySyncPull(folder)).memories]);
  } catch {
    return local;
  }
}
