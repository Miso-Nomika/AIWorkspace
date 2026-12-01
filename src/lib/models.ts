// 모델 선택지와 응답 통계 표시 (순수 함수, 외부 의존 없음 — node로 직접 테스트 가능)
// 실제 값 검사는 Rust(agent.rs)가 한 번 더 한다.

import type { LeadModel, RunStats } from "./types";

export interface ModelChoice<T extends string> {
  id: T;
  label: string;
  hint: string;
}

/** 총괄 모델 — 요청을 보고 직접 처리하거나 팀을 짜고, 작업현황.md를 관리한다 */
export const LEAD_MODEL_CHOICES: ModelChoice<LeadModel>[] = [
  { id: "sonnet", label: "Sonnet", hint: "빠르고 저렴합니다. 작은 일이 많은 프로젝트에 알맞습니다." },
  { id: "opus", label: "Opus", hint: "팀을 짜고 판단하는 총괄에 알맞습니다. Sonnet의 약 2배 사용량입니다 (기본)." },
  { id: "fable", label: "Fable", hint: "가장 고성능입니다. 사용량이 가장 큽니다." },
];

export const DEFAULT_LEAD_MODEL: LeadModel = "opus";

/** 저장된 값이 선택지에 없으면(이전 버전·손상) 기본값 */
export function pickLeadModel(value: string | undefined): LeadModel {
  return LEAD_MODEL_CHOICES.find((c) => c.id === value)?.id ?? DEFAULT_LEAD_MODEL;
}

export type MemberModel = "sonnet" | "opus";

const MEMBER_HINT = "이 역할 팀원이 쓸 모델 — Opus는 비용이 약 2배";
export const MEMBER_MODEL_CHOICES: ModelChoice<MemberModel>[] = [
  { id: "sonnet", label: "Sonnet", hint: MEMBER_HINT },
  { id: "opus", label: "Opus", hint: MEMBER_HINT },
];

/** 저장된 값이 선택지에 없으면 sonnet */
export function pickMemberModel(value: string | undefined): MemberModel {
  return MEMBER_MODEL_CHOICES.find((c) => c.id === value)?.id ?? "sonnet";
}

const FAMILY_NAME:Record<string, string> = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", fable: "Fable" };
const MODEL_ID = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/;
const MODEL_ID_OLD = /^claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku|fable)(?:-\d{8})?$/;

/** 모델 ID에서 계열(별칭)과 버전을 읽는다. 알려진 형식이 아니면 null — 추측하지 않는다 */
export function parseModelId(id: string | undefined): { family: string; version: string } | null {
  if (!id) return null;
  const m = MODEL_ID.exec(id);
  if (m) return { family: m[1], version: m[3] ? `${m[2]}.${m[3]}` : m[2] };
  const o = MODEL_ID_OLD.exec(id);
  if (o) return { family: o[3], version: o[2] ? `${o[1]}.${o[2]}` : o[1] };
  return null;
}

/** 사람이 읽는 모델 이름 (예: claude-opus-5-5 → "Opus 5.5"). 알 수 없는 ID는 원문 그대로 */
export function modelLabel(id: string | undefined): string {
  const parsed = parseModelId(id);
  return parsed ? `${FAMILY_NAME[parsed.family]} ${parsed.version}` : (id ?? "");
}

/** 실행 때 본 모델 ID 기록 (별칭 → 실제 ID). 예: { opus: "claude-opus-5-5" } */
export type ModelSeen = Record<string, string>;

/** 선택지 이름: 본 적이 있으면 "Opus 5.5", 없으면 별칭만 */
export function aliasLabel(alias: string, seen: ModelSeen | undefined): string {
  const name = FAMILY_NAME[alias] ?? alias;
  const parsed = parseModelId(seen?.[alias]);
  return parsed && parsed.family === alias ? `${name} ${parsed.version}` : name;
}

/** 새로 본 모델 ID를 기록에 반영한다. 읽을 수 없는 ID면 기록을 그대로 둔다 */
export function withModelSeen(seen: ModelSeen | undefined, id: string | undefined): ModelSeen {
  const parsed = parseModelId(id);
  if (!parsed || !id || seen?.[parsed.family] === id) return seen ?? {};
  return { ...seen, [parsed.family]: id };
}

/** 직전 실행이 끝났을 때의 세션 누적 비용 (Claude Code의 total_cost_usd는 --resume으로 이어진 세션 전체의 누적값이다) */
export interface CostMark {
  sessionId: string;
  totalUsd: number;
}

/**
 * 이번 실행 하나의 비용. 직전 실행의 세션을 이어받았으면(resumedFrom이 직전 세션과 같음) 누적값의 차이,
 * 새 세션이거나 기록이 없으면 누적값 그대로. 누적값이 줄었으면(세션이 바뀐 경우) 그대로 쓴다.
 */
export function runCost(totalUsd: number, resumedFrom: string | undefined, mark: CostMark | undefined): number {
  if (mark && resumedFrom && mark.sessionId === resumedFrom && totalUsd >= mark.totalUsd) return totalUsd - mark.totalUsd;
  return totalUsd;
}

/** 걸린 시간: 1분 미만은 초(소수 첫째 자리), 이상은 "분 초" */
export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}초`;
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}분 ${total % 60}초`;
}

/** 비용(USD): 1센트 미만은 소수 셋째 자리까지 */
export function formatCost(usd: number): string {
  return usd < 0.01 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

/** 세션 % 추정용 누적 (저장된 답변의 Σ sessionPct, Σ costUsd, 건수). 저장소가 읽거나 답변이 저장될 때 갱신한다 */
export interface PctSamples {
  sumPct: number;
  sumCost: number;
  n: number;
}

export const PCT_MIN_SAMPLES = 20;
export const PCT_DEFAULT_RATIO = 1.4;
/** 실측 시작값 (27건: 합계 $25.02, 세션 35%) */
export const PCT_SEED: PctSamples = { sumPct: 35, sumCost: 25.02, n: 27 };

let pctSamples: PctSamples = PCT_SEED;

export function setPctSamples(s: PctSamples) {
  pctSamples = s;
}

export function getPctSamples(): PctSamples {
  return pctSamples;
}

/** 답변 하나를 누적에 더한 새 값 (costUsd·sessionPct가 없거나 비용이 0이면 그대로) */
export function addPctSample(s: PctSamples, stats: { costUsd?: number; sessionPct?: number } | undefined): PctSamples {
  if (!stats || stats.costUsd === undefined || stats.costUsd <= 0 || stats.sessionPct === undefined) return s;
  return { sumPct: s.sumPct + stats.sessionPct, sumCost: s.sumCost + stats.costUsd, n: s.n + 1 };
}

/** 비용 1달러당 세션 % (표본이 적으면 기본값) */
export function pctPerUsd(s: PctSamples = pctSamples): number {
  return s.n >= PCT_MIN_SAMPLES && s.sumCost > 0 ? s.sumPct / s.sumCost : PCT_DEFAULT_RATIO;
}

/** 세션 % 추정치 (비용 × 비율). 비용이 없으면 undefined */
export function estimateSessionPct(costUsd: number | undefined): number | undefined {
  return costUsd !== undefined && costUsd >= 0 ? costUsd * pctPerUsd() : undefined;
}

/** 세션 % 툴팁 문구 */
export function sessionPctTip(costUsd: number | undefined): string {
  if (costUsd === undefined) return "세션 %는 5시간 사용 한도 대비 증가분(근사치)";
  return `세션 %는 비용×실측 비율(${pctSamples.n}건 기준 ${pctPerUsd().toFixed(2)}%/$) 추정`;
}

/** 응답 아래에 보여줄 한 줄 (예: "12초 · 약 $0.07"). 표시할 값이 없으면 빈 문자열 */
export function formatRunStats(stats: RunStats | undefined): string {
  const parts: string[] = [];
  if (stats?.model) parts.push(modelLabel(stats.model));
  if (stats?.durationMs !== undefined && stats.durationMs >= 0) parts.push(formatDuration(stats.durationMs));
  if (stats?.sessionPct !== undefined) {
    const est = estimateSessionPct(stats.costUsd);
    const p = stats.sessionPct;
    if (est !== undefined) parts.push(`세션 ≈${est.toFixed(3)}%`);
    else parts.push(p <= 0 ? "세션 0%" : p < 1 ? "세션 1% 미만" : `세션 ${Math.round(p * 10) / 10}%`);
  } else if (stats?.costUsd !== undefined && stats.costUsd >= 0) parts.push(`약 ${formatCost(stats.costUsd)}`);
  return parts.join(" · ");
}
