import type { ChatMessage } from "./types";

/**
 * 새 요약 경계가 막 생긴 대화(마지막 경계 = 맨 끝 쪽의 compactBoundary 메시지)에서,
 * "그 이전 경계" 메시지보다 앞의 메시지를 지운다. 이전 경계가 없으면(첫 경계) 지우지 않는다.
 * 자동 학습이 아직 처리하지 않은 메시지(시각이 learnedUntil보다 늦음, learnedUntil이 없으면 전부)는 지우지 않으므로
 * 지우는 범위는 "이전 경계 앞 + 처리된 시각까지"의 앞부분이다. 지운 뒤 첫 메시지에 trimmedBefore를 붙인다.
 */
export function trimBeforePreviousBoundary(messages: ChatMessage[], learnedUntil: string | null): ChatMessage[] {
  const marks: number[] = [];
  messages.forEach((m, i) => {
    if (m.compactBoundary) marks.push(i);
  });
  if (marks.length < 2) return messages;
  const previous = marks[marks.length - 2];
  let cut = 0;
  while (cut < previous && learnedUntil && messages[cut].createdAt <= learnedUntil) cut++;
  if (cut === 0) return messages;
  const rest = messages.slice(cut);
  rest[0] = { ...rest[0], trimmedBefore: true };
  return rest;
}
