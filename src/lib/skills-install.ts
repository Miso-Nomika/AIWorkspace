// GitHub 링크로 스킬 설치: Rust `skills_install_url`의 오류 코드를 쉬운 한국어 안내로 바꾼다 (순수 함수 — node로 테스트 가능).

const MESSAGES: Record<string, string> = {
  INVALID_URL: "GitHub 주소가 맞지 않습니다. 스킬 폴더(…/tree/브랜치/폴더), SKILL.md 파일(…/blob/브랜치/폴더/SKILL.md) 또는 저장소(github.com/소유자/저장소) 주소를 넣어 주세요.",
  NOT_FOUND: "그 주소에서 폴더를 찾지 못했습니다. 공개 저장소인지, 브랜치와 폴더 이름이 맞는지 확인해 주세요.",
  NO_SKILL_MD: "폴더 바로 아래에 SKILL.md가 없습니다. 저장소 주소라면 루트에 SKILL.md가 있거나 skills/ 아래 스킬이 하나여야 합니다.",
  BAD_NAME: "스킬 이름으로 쓸 수 없는 폴더 이름입니다.",
  TOO_LARGE: "스킬이 너무 큽니다 (파일 200개·합계 5MB까지).",
  NETWORK: "GitHub에서 받지 못했습니다. 인터넷 연결을 확인하고 잠시 뒤 다시 시도해 주세요. (짧은 시간에 많이 받으면 GitHub가 잠시 막을 수 있습니다)",
  EXTERNAL_BLOCKED: "점검용 실행에서는 외부 서버에 접속하지 않습니다.",
};

/** 설치 오류(코드 글, Error, invoke가 던진 글)를 사용자에게 보여 줄 한국어 문장으로 */
export function skillInstallError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  const code = Object.keys(MESSAGES).find((c) => text.includes(c));
  return code ? MESSAGES[code] : `스킬을 설치하지 못했습니다. ${text}`.trim();
}
