"use client";

// 턴마다 공통 메모리 학습 (데스크톱 전용).
// 채팅 답이 끝날 때마다 Haiku(도구 없음) 한 번으로 사용자의 평가 피드백만 골라 공통 메모리에 반영한다.
// 화면을 막지 않고 백그라운드로 돌고, 실패하면 아무것도 반영하지 않고 로그만 남긴다.
// 반영은 learnIntoStore → Drive 동기화·에이전트용 파일 내보내기가 뒤따른다.

import { desktop, isDesktop } from "./desktop";
import { buildTurnLearnPrompt, extractLearned, shouldLearnTurn, TURN_LEARN_LIMIT } from "./memory-prompt";
import { latestMemory } from "./memory-store";
import { learnIntoStore } from "./store";

// 턴이 겹쳐도 메모리 읽기-쓰기가 엇갈리지 않게 한 줄로 처리한다
let chain: Promise<unknown> = Promise.resolve();

async function learn(userText: string, previousAnswer: string): Promise<void> {
  try {
    const memory = await latestMemory();
    const output = await desktop.memoryAnalyze(buildTurnLearnPrompt(userText, previousAnswer, memory.text), "haiku");
    const { learned } = extractLearned(output, TURN_LEARN_LIMIT);
    if (learned.length) await learnIntoStore(learned);
  } catch (error) {
    console.error("[memory] 턴 학습 실패 — 반영하지 않았습니다", error);
  }
}

/**
 * 끝난 턴에서 학습한다 (기다리지 않는다). userText: 이번 턴에 사용자가 보낸 글, previousAnswer: 사용자가 평가한 직전 어시스턴트 답변.
 * 사용자 글이 비어 있으면 호출하지 않는다.
 */
export function learnFromTurn(userText: string, previousAnswer: string): void {
  if (!isDesktop() || !shouldLearnTurn(userText)) return;
  chain = chain.then(() => learn(userText, previousAnswer));
}
