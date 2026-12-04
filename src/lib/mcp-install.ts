// MCP 추가: Rust 오류 코드를 한국어 안내로, 자리표시 값 판별 (순수 함수 — node로 테스트 가능).

const MESSAGES: Record<string, string> = {
  NO_MCP_CONFIG: "설정을 찾지 못했습니다. README의 mcpServers JSON을 붙여넣어 주세요.",
  INVALID_URL: "GitHub 주소가 맞지 않습니다. github.com/소유자/저장소 주소를 넣어 주세요.",
  NOT_FOUND: "그 주소에서 README를 찾지 못했습니다. 공개 저장소인지 확인해 주세요.",
  NETWORK: "GitHub에서 받지 못했습니다. 인터넷 연결을 확인하고 잠시 뒤 다시 시도해 주세요.",
  EXTERNAL_BLOCKED: "점검용 실행에서는 외부 서버에 접속하지 않습니다.",
  BAD_NAME: "MCP 이름으로 쓸 수 없는 글자가 들어 있습니다.",
};

export function mcpInstallError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  const code = Object.keys(MESSAGES).find((c) => text.includes(c));
  return code ? MESSAGES[code] : `MCP를 처리하지 못했습니다. ${text}`.trim();
}

const TEST_MESSAGES: Record<string, string> = {
  NOT_FOUND: "저장된 MCP 설정을 찾지 못했습니다",
  SPAWN_FAILED: "서버를 실행하지 못했습니다",
  EXITED: "서버가 응답 전에 종료됐습니다",
  TIMEOUT: "60초 안에 응답이 없습니다",
  BAD_RESPONSE: "서버 응답이 MCP 형식이 아닙니다",
  HTTP_ERROR: "서버가 오류로 응답했습니다",
  EXTERNAL_BLOCKED: "점검용 실행에서는 외부 서버에 접속하지 않습니다",
};

/** 연결 시험 오류 코드의 한국어 설명 (모르는 코드는 그대로) */
export function mcpTestErrorText(code: string): string {
  const key = Object.keys(TEST_MESSAGES).find((c) => code.includes(c));
  return key ? TEST_MESSAGES[key] : code;
}

/** "AI에게 맡기기"로 프로젝트 채팅에 보낼 지시 */
export function mcpFixPrompt(name: string, code: string, stderr: string, configPath: string | null): string {
  return [
    `MCP 서버 '${name}'의 연결 시험이 실패했습니다.`,
    `오류: ${code} (${mcpTestErrorText(code)})`,
    "서버 stderr 끝부분:",
    "```",
    stderr.trim() || "(출력 없음)",
    "```",
    `설정 파일: ${configPath ?? "(알 수 없음)"}`,
    "원인을 찾아 이 설정 파일만 고치세요. 고친 뒤 설정의 명령으로 서버를 직접 실행해 MCP initialize 요청에 응답하는지 확인하세요. 프로그램 설치처럼 이 PC를 바꾸는 일은 하지 말고, 필요하면 무엇을 설치해야 하는지 안내하세요. 끝나면 지침 칸에서 '다시 시험'을 누르라고 알려 주세요.",
  ].join("\n");
}

/** 값이 비었거나 <…>·YOUR_…·${…} 같은 자리표시면 true (사용자가 채워야 한다) */
export function isPlaceholder(value: string): boolean {
  const v = value.trim();
  return !v || /<[^>]*>/.test(v) || /^your[_-]/i.test(v) || /\$\{[^}]*\}/.test(v);
}
