"use client";

// 공통 메모리의 옛 영어 줄을 한국어로 한 번 되돌린다 (데스크톱, 백그라운드). 공통 메모리는 사용자에게 보이므로 한국어로 쓴다.
// - 한글 비율이 30% 이하이고 라틴 글자가 있는 줄만 대상 (고유명사·파일 이름이 섞인 한국어 줄은 건드리지 않는다).
// - Claude(sonnet, 도구 없음) 한 번으로 줄 단위 번역 → 같은 줄을 제자리에서 바꾼다. 실패하면 아무것도 바꾸지 않는다.
// - 쓰기 전에 이전 {text, projects}를 앱 데이터 `memory-backup-before-ko`에 한 번만 남긴다.
// - 점검용 실행(AIWORKSPACE_DATA_DIR)에서는 Claude를 부르지 않는다. 공통 글(text)만 옮기고 프로젝트 묶음은 건드리지 않는다.

import { desktop, isDesktop } from "./desktop";
import { bullet, lineKey, memoryLines } from "./memory-core";
import { latestMemory, updateMemory } from "./memory-store";
import { getStored, setStored } from "./storage";

const BACKUP_KEY = "memory-backup-before-ko";
const MAX_LINES_PER_CALL = 120;
const KOREAN_RATIO = 0.3;

/** 한글이 (한글 + 라틴 글자)의 30% 미만이고 라틴 글자가 있는 영어 줄인지 */
export function isEnglishLine(line: string): boolean {
  const hangul = (line.match(/[ᄀ-ᇿ㄰-㆏가-힯]/g) ?? []).length;
  const latin = (line.match(/[A-Za-z]/g) ?? []).length;
  return latin > 0 && hangul / (hangul + latin) < KOREAN_RATIO;
}

/** 줄 목록을 한 줄씩 한국어로 번역시키는 프롬프트 (출력: 같은 길이·순서의 JSON 문자열 배열) */
export function buildTranslatePrompt(lines: string[]): string {
  const numbered = lines.map((l, i) => `${i + 1}. ${lineKey(l)}`).join("\n");
  return [
    "Translate each numbered memory line below into one concise Korean sentence.",
    "Rules:",
    "- Preserve the meaning exactly. Do not add, merge, split, reorder or drop lines.",
    "- Keep proper nouns, file names, code, commands and tag syntax (such as <aiws-...> tags) exactly as they are.",
    `- Output ONLY a JSON array of ${lines.length} strings, in the same order, one translated string per input line. No numbering, no bullets, no code fence, no commentary.`,
    "",
    "Lines:",
    numbered,
  ].join("\n");
}

/** Claude 출력에서 JSON 배열을 꺼낸다. 입력과 같은 길이의 비어 있지 않은 문자열 배열이 아니면 null */
export function parseTranslation(output: string, inputLines: string[]): string[] | null {
  const start = output.indexOf("[");
  const end = output.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== inputLines.length) return null;
  const result: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string") return null;
    const text = item.replace(/^\s*[-*•]\s*/, "").replace(/\s*\n\s*/g, " ").trim();
    if (!text) return null;
    result.push(text);
  }
  return result;
}

/** 점검용 실행인지 (`desktop.isTestRun`). 알 수 없으면 점검용으로 보고 건너뛴다 */
async function isCheckRun(): Promise<boolean> {
  try {
    return (await desktop.isTestRun()) !== false;
  } catch {
    return true;
  }
}

let running = false;
let failures = 0; // 실패해도 이번 실행 중 한 번만 더 시도한다

/** 영어 줄을 한국어로 옮긴다 (한 번에 최대 120줄, 남으면 다음 실행이 이어 간다). 바꾼 줄이 있으면 true */
export async function translateMemory(): Promise<boolean> {
  if (running || failures >= 2 || !isDesktop()) return false;
  running = true;
  try {
    const source = await latestMemory();
    const lines = memoryLines(source.text).filter(isEnglishLine);
    if (!lines.length) return false;
    if (await isCheckRun()) return false;
    const batch = lines.slice(0, MAX_LINES_PER_CALL);
    const output = await desktop.memoryAnalyze(buildTranslatePrompt(batch));
    const translated = parseTranslation(output, batch);
    if (!translated) throw new Error("TRANSLATE_INVALID");
    // 같은 줄이 여러 곳에 있어도 같은 번역을 쓴다
    const map = new Map<string, string>();
    batch.forEach((line, i) => map.set(lineKey(line), translated[i]));
    const changed = await updateMemory((current) => {
      let count = 0;
      const out = memoryLines(current.text).map((line) => {
        const korean = map.get(lineKey(line));
        if (korean === undefined) return line;
        count++;
        return bullet(korean);
      });
      if (count > 0 && getStored<unknown>(BACKUP_KEY, null) === null) setStored(BACKUP_KEY, { text: current.text, projects: current.projects });
      return { text: out.join("\n"), projects: current.projects, changed: count };
    });
    return changed > 0;
  } catch (error) {
    failures++;
    console.error("[memory] 한국어 번역 실패 — 메모리는 바뀌지 않았습니다", error);
    return false;
  } finally {
    running = false;
  }
}
