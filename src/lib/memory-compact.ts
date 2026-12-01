"use client";

// 공통 메모리 자동 압축 (데스크톱, 백그라운드).
// 학습 반영 뒤 글이 MEMORY_COMPACT_THRESHOLD(6,000자)를 넘으면 Claude(sonnet, 도구 없음) 한 번으로 줄인다.
// - 같은 뜻 합치기, 모든 줄은 한국어 한 줄로 다시 쓴다 (프로젝트 묶음은 더 이상 만들지 않는다).
// - 압축 직전 Drive 최신본을 받아 그 위에서 한다.
// - 실패(빈 글·JSON 아님·더 길어짐·호출 오류)하면 아무것도 바꾸지 않는다.

import { desktop } from "./desktop";
import { lineKey, memoryLines } from "./memory-core";
import { buildCompactPrompt, MEMORY_COMPACT_THRESHOLD, parseCompaction } from "./memory-prompt";
import { latestMemory, updateMemory } from "./memory-store";
import { translateMemory } from "./memory-translate";
import type { Memory } from "./types";

const RETRY_AFTER_FAIL_MS = 10 * 60_000;

let compacting = false;
let lastFailAt = 0;

/** 글이 한도를 넘었으면 압축한다 (이미 실행 중이면 무시). 압축했으면 true */
export async function compactMemory(force = false): Promise<boolean> {
  if (compacting) return false;
  if (!force && Date.now() - lastFailAt < RETRY_AFTER_FAIL_MS) return false;
  compacting = true;
  try {
    const source = await latestMemory();
    if (source.text.length <= MEMORY_COMPACT_THRESHOLD && !force) return false;
    const output = await desktop.memoryAnalyze(buildCompactPrompt(source.text));
    const result = parseCompaction(output, source.text);
    if (!result) throw new Error("COMPACT_INVALID");
    const known = new Set(memoryLines(source.text).map(lineKey));
    const changed = await updateMemory((current) => {
      // 압축하는 동안 새로 학습된 줄은 잃지 않도록 뒤에 붙인다
      const extra = memoryLines(current.text).filter((l) => !known.has(lineKey(l)));
      return { text: [result.common, ...extra].join("\n"), projects: current.projects, changed: 1 };
    });
    return changed > 0;
  } catch (error) {
    lastFailAt = Date.now();
    console.error("[memory] 자동 압축 실패 — 메모리는 바뀌지 않았습니다", error);
    return false;
  } finally {
    compacting = false;
  }
}

/** 학습 반영 뒤 호출: 글이 한도를 넘었으면 백그라운드로 압축한다 (기다리지 않는다) */
export function maybeCompactMemory(memory: Memory) {
  // 압축은 전체를 한국어로 다시 쓰므로, 압축하는 경우에는 번역을 건너뛴다
  if (memory.text.length > MEMORY_COMPACT_THRESHOLD) void compactMemory();
  else void translateMemory();
}

