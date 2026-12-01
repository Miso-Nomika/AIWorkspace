// 공통 메모리 글(줄 목록)에 학습 변경을 적용하는 순수 함수 (외부 의존 없음 — node로 직접 테스트 가능).
// 메모리는 분류 없는 "- 문장" 줄 목록이고, AI가 add·replace·remove 태그로 전담해 관리한다.

export interface LearnedItem {
  op: "add" | "replace" | "remove";
  /** replace일 때 바꿀 옛 줄 */
  from?: string;
  /** add·replace: 새 문장, remove: 지울 줄 */
  content: string;
}

/** 한 줄짜리 불릿 ("- 내용") */
export function bullet(text: string): string {
  return `- ${text.trim().replace(/\s*\n\s*/g, " ")}`;
}

/** 줄 비교용: 앞의 "- "와 공백 차이를 무시한다 */
export function lineKey(line: string): string {
  return line.normalize("NFC").trim().replace(/^[-*•]\s*/, "").replace(/\s+/g, " ").trim();
}

export function memoryLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim());
}

// 비밀번호·키·토큰처럼 보이는 내용. 학습 결과는 Drive·프로젝트 파일(git)에 남으므로 저장 전에 거른다.
const SENSITIVE_PATTERNS: RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/, // OpenAI·Anthropic 등 API 키 (sk-…, sk-ant-…)
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub 토큰
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/, // AWS 액세스 키
  /\bAIza[0-9A-Za-z_-]{30,}/, // Google API 키
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack 토큰
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /:\/\/[^/\s:@]+:[^/\s@]+@/, // 주소에 들어 있는 아이디:비밀번호
  /\b(?:password|passwd|pwd|secret|api[_ -]?key|access[_ -]?token|token)\s*[:=]\s*["']?[^\s"']{6,}/i, // password: 값
  /(?:비밀번호|비번|패스워드|암호|토큰|시크릿)\s*(?:은|는|이|가)?\s*[:=]?\s*["']?[^\s"']*\d[^\s"']*/, // 비번은 철수0312야 (값에 숫자가 있을 때만)
];

/** 비밀번호·API 키·토큰처럼 보이는지. 학습 결과를 저장하기 전에 걸러 낸다 (패턴 기반이라 모든 비밀을 잡지는 못한다) */
export function looksSensitive(text: string): boolean {
  if (SENSITIVE_PATTERNS.some((re) => re.test(text))) return true;
  // 길고 무작위로 보이는 한 덩어리(공백 없이 32자 이상, 영문자와 숫자가 섞임). 주소는 제외
  return text.split(/\s+/).some((token) => token.length >= 32 && !/^https?:\/\//i.test(token) && /[A-Za-z]/.test(token) && /\d/.test(token) && /^[A-Za-z0-9+/_=-]+$/.test(token));
}

/**
 * 학습 변경을 글에 적용한다.
 * - add: 글 끝에 한 줄 추가 (같은 줄이 있으면 무시)
 * - replace: from 줄을 새 문장으로 바꾼다 (from이 없으면 add처럼 추가)
 * - remove: 일치하는 줄을 지운다 (공백·앞의 "- " 무시)
 * 비밀번호·키·토큰처럼 보이는 add·replace는 저장하지 않는다. changed: 실제로 바뀐 항목 수.
 */
export function applyLearned(text: string, items: LearnedItem[]): { text: string; changed: number } {
  let lines = memoryLines(text);
  let changed = 0;
  for (const item of items) {
    const key = lineKey(item.content);
    if (!key) continue;
    if (item.op === "remove") {
      const kept = lines.filter((line) => lineKey(line) !== key);
      if (kept.length !== lines.length) {
        lines = kept;
        changed++;
      }
      continue;
    }
    if (looksSensitive(item.content)) continue;
    const exists = lines.findIndex((line) => lineKey(line) === key);
    const fromKey = item.op === "replace" && item.from ? lineKey(item.from) : "";
    const at = fromKey ? lines.findIndex((line) => lineKey(line) === fromKey) : -1;
    if (at >= 0) {
      if (exists >= 0 && exists !== at) lines = lines.filter((_, i) => i !== at);
      else if (exists === at) continue;
      else lines = lines.map((line, i) => (i === at ? bullet(item.content) : line));
      changed++;
      continue;
    }
    if (exists >= 0) continue;
    lines = [...lines, bullet(item.content)];
    changed++;
  }
  return { text: lines.join("\n"), changed };
}

/** 메모리 본문: 공통 글 + 프로젝트 이름별 묶음 */
export interface MemoryBody {
  text: string;
  projects: Record<string, string>;
}

/** 학습 변경을 공통 글에 적용한다. projects는 옛 묶음이라 그대로 둔다 (더 이상 쓰지 않는다) */
export function applyLearnedMemory(memory: MemoryBody, items: LearnedItem[]): MemoryBody & { changed: number } {
  const out = applyLearned(memory.text, items);
  return { text: out.text, projects: memory.projects, changed: out.changed };
}
