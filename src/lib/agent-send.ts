// 실행 중인 총괄에게 사용자 메시지를 더 보내는 일의 순수 부분 (Rust `agent_send`의 오류 코드 해석).
// 입력이 이미 닫혔거나 실행이 끝났으면 false — 호출한 쪽이 이번 실행이 끝난 뒤 새 실행으로 보낸다.

/** 실행이 이미 끝났거나 표준 입력이 닫혀 더 보낼 수 없는 오류인지 */
export function isRunClosed(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return text.includes("RUN_NOT_FOUND") || text.includes("RUN_INPUT_CLOSED");
}

/** send가 성공하면 true, 닫힌 실행이면 false, 그 밖의 오류는 그대로 던진다 */
export async function sendToRun(send: () => Promise<unknown>): Promise<boolean> {
  try {
    await send();
    return true;
  } catch (error) {
    if (isRunClosed(error)) return false;
    throw error;
  }
}
