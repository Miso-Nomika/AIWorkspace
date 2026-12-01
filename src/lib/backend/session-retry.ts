// 이어 갈 세션이 지워진 실행의 자동 재시도 판단 (순수 함수 — node로 직접 테스트 가능)

import { isSessionLostError } from "../chat-core.ts";

/**
 * 세션을 이어 가려던 실행이 "대화를 찾을 수 없음"으로 시작도 못 하고 끝났는지.
 * 오류 설명은 결과 글(text)에 담겨 온다. 일한 흔적(활동·팀원)이 있으면 재시도하지 않는다.
 */
export function shouldRetryWithoutSession(
  req: { sessionId?: string; teamSeeds?: unknown[] },
  result: { isError?: boolean; cancelled?: boolean; text: string; activity: unknown[]; team: unknown[] },
): boolean {
  if (!req.sessionId || req.teamSeeds?.length) return false; // 팀원에게 말을 전달하는 턴은 옛 세션이 없으면 의미가 없다
  if (!result.isError || result.cancelled) return false;
  if (result.activity.length > 0 || result.team.length > 0) return false;
  return isSessionLostError(result.text);
}
