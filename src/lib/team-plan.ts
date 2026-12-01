// 작업 흐름 박스: 총괄의 실제 활동(조사·팀원 호출·직접 수정·정리)에서만 만든다. 계획 태그는 해석하지 않는다.
// 모델이 아직 `<aiws-plan>`·`<aiws-step>` 글을 쓰더라도(옛 대화에도 남아 있다) 화면에서는 stripPlanTags로 숨긴다.
// (순수 함수, node로 직접 테스트 가능 — 상대 import는 확장자를 쓴다)

import type { TeamMember } from "./team-status.ts";

/** 작업 박스 상태 */
export type BoxState = "pending" | "doing" | "done" | "unfinished" | "waiting" | "stopped";

const PLAN_BLOCK = "<aiws-plan>([\\s\\S]*?)</aiws-plan>";
const STEP_TAG = "<aiws-step\\b([^>]*?)\\s*/?>";
// 스트리밍 중 닫히지 않은 태그: 열린 계획은 끝까지, 열린 단계 태그는 `>` 전까지, 글 끝에 걸린 태그 앞부분(`<aiws-p`, `<aiws-s` 등)
const OPEN_TAIL_RE = /<aiws-plan>[\s\S]*$|<aiws-step\b[^>]*$|<(?:a(?:i(?:w(?:s(?:-(?:p(?:l(?:a(?:n)?)?)?|s(?:t(?:e(?:p)?)?)?)?)?)?)?)?)?$/;

/** 작업 흐름의 작업 박스 한 칸 */
export interface FlowTask {
  key: string;
  /** member = 팀원 호출 하나(Agent 또는 SendMessage로 다시 부른 호출), auto = 조사·직접 수정·정리 */
  source: "member" | "auto";
  title: string;
  state: BoxState;
  /** 이 박스 아래에 붙는 팀원 호출(항목)의 id */
  members: string[];
  /** 가지 모양 배치용 줄 번호: 0 = 본줄. 칸(x)은 목록 순서(index)를 그대로 쓴다 */
  lane: number;
  /** 이 박스로 이어지는 앞 박스들의 key (선이 들어오는 곳). 비어 있으면 뿌리 */
  from: string[];
  /**
   * 가로 칸: 뿌리(from 없음)는 0, 아니면 from 박스들의 col 최댓값 + 1. 같은 from을 나눠 가진 형제는 같은 칸에 줄(lane)로 쌓이고,
   * 이어가기는 앞 박스 칸 + 1, 합치기는 모든 끝의 칸 + 1. 같은 (col, lane) 칸에는 박스가 둘 들어가지 않는다 (겹치면 칸을 밀어 낸다)
   */
  col: number;
}

export interface FlowCandidate {
  /** 실행 중에는 호출(tool_use) id, 저장된 요약에서는 임의 고유 값 */
  id: string;
  /** 번호 붙인 표시 이름 */
  name: string;
  /** 맡은 일 (Agent description의 `:` 뒷부분, 다시 부른 호출은 SendMessage의 summary) */
  title: string;
  state: BoxState;
  /** 같은 팀원을 다시 부른 호출끼리 같은 값 (실행 중에는 처음 호출 id, 저장된 요약에서는 스레드 이름) */
  who?: string;
  /** 일을 시작·끝낸 시각(ISO) — 병렬·이어가기 배치용. 없으면 순서대로 본줄에 둔다 */
  startedAt?: string;
  endedAt?: string;
  /** 새 지시로 바뀌어 stopped로 닫힌 앞 호출의 id — 이 호출이 그 박스를 같은 줄에서 그대로 이어받는다 */
  continues?: string;
}

/** 이 호출이 `at`(ms) 시점에 이미 끝났는지: 끝난 시각이 있으면 그것으로, 없으면 상태(done·unfinished·stopped)로 */
function endedBy(c: FlowCandidate, at: number): boolean {
  const end = c.endedAt ? Date.parse(c.endedAt) : NaN;
  if (!Number.isNaN(end)) return end <= at;
  return c.state === "done" || c.state === "unfinished" || c.state === "stopped";
}

/**
 * 호출 시각으로 가지 모양 배치(lane·from)를 정한다 (tasks를 제자리에서 채운다, 칸 = 목록 순서).
 * - 병렬: 앞선 팀원 호출이 아직 일하는 중에 시작한 호출은 갈라진다 — 일하는 박스들이 안 쓰는 가장 작은 줄, from은 가장 먼저 시작한 일하는 형제와 같다.
 * - 이어가기: 같은 팀원을 다시 부른 호출은 그 팀원의 앞 박스가 아직 열린 끝이고(그 뒤에 합쳐지지 않았고) 다른 팀원이 일하는 중이며 그 줄이 비어 있을 때만 그 줄에 이어진다(from = 그 박스). 일하는 팀원이 없으면 다시 부른 호출도 새 호출처럼 합친다.
 * - 합치기: 일하는 팀원 호출이 없을 때 시작한 호출은 열린 끝(마지막으로 합친 뒤 줄마다의 끝)을 모두 from으로, 줄은 그 중 가장 작은 것.
 * - 자동 박스: 조사는 뿌리(줄 0, from 없음), 직접 수정·정리는 합치기처럼 열린 끝을 모두 받는다.
 * - 시각이 없는 호출(저장된 옛 요약 등)은 본줄에서 앞 박스 하나만 from으로 순서대로 잇는다.
 */
function layoutFlow(tasks: FlowTask[], candidates: FlowCandidate[]): FlowTask[] {
  const byId = new Map(candidates.map((c) => [c.id, c]));
  let tips: { key: string; lane: number }[] = [];
  const placed: { task: FlowTask; cand: FlowCandidate }[] = [];
  // 새 지시로 이어받은 stopped 박스의 key. 이 박스만 열린 끝으로 남고, 그 밖의 stopped 박스는 끝이 아니다(뒤 박스가 from으로 삼지 않는다)
  const continued = new Set(candidates.flatMap((c) => (c.continues ? [`m${c.continues}`] : [])));
  /** stopped 박스는 열린 끝에서 뺀다. 합치기로 앞 끝들을 모두 대체했다면 그 앞 끝들을 다시 열린 끝으로 돌려놓는다 */
  const settleTips = (t: FlowTask, next: { key: string; lane: number }[]): { key: string; lane: number }[] => {
    if (byId.get(t.members[0])?.state !== "stopped" || continued.has(t.key)) return next;
    const rest = next.filter((x) => x.key !== t.key);
    if (rest.length > 0) return rest;
    return t.from.map((key) => ({ key, lane: tasks.find((x) => x.key === key)?.lane ?? 0 }));
  };
  tasks.forEach((t, i) => {
    const cand = t.source === "member" ? byId.get(t.members[0]) : undefined;
    const start = cand?.startedAt ? Date.parse(cand.startedAt) : NaN;
    if (t.source === "auto") {
      if (t.key === "a-research") {
        t.lane = 0;
        t.from = [];
      } else {
        t.lane = tips.length ? Math.min(...tips.map((x) => x.lane)) : 0;
        t.from = tips.map((x) => x.key);
      }
      tips = [{ key: t.key, lane: t.lane }];
      return;
    }
    if (!cand || Number.isNaN(start)) {
      t.lane = 0;
      t.from = i > 0 ? [tasks[i - 1].key] : [];
      tips = [{ key: t.key, lane: 0 }];
      if (cand) tips = settleTips(t, tips);
      if (cand) placed.push({ task: t, cand });
      return;
    }
    // 새 지시로 앞 박스를 바꾼 호출: 그 박스가 있던 줄에서 그대로 이어받는다 (앞 박스는 stopped로 닫혀 있고, 이 박스가 새 끝)
    const origin = cand.continues ? placed.find((p) => p.task.key === `m${cand.continues}`) : undefined;
    if (origin) {
      t.lane = origin.task.lane;
      t.from = [origin.task.key];
      tips = settleTips(t, [...tips.filter((x) => x.key !== origin.task.key), { key: t.key, lane: t.lane }]);
      placed.push({ task: t, cand });
      return;
    }
    const running = placed.filter((p) => !endedBy(p.cand, start));
    const runningLanes = new Set(running.map((p) => p.task.lane));
    const prev = cand.who === undefined ? undefined : [...placed].reverse().find((p) => p.cand.who === cand.who);
    if (prev && running.length > 0 && tips.some((x) => x.key === prev.task.key) && endedBy(prev.cand, start) && !runningLanes.has(prev.task.lane)) {
      t.lane = prev.task.lane;
      t.from = [prev.task.key];
      tips = settleTips(t, [...tips.filter((x) => x.key !== prev.task.key), { key: t.key, lane: t.lane }]);
    } else if (running.length > 0) {
      let lane = 0;
      while (runningLanes.has(lane)) lane++;
      const first = running.reduce((a, b) => (Date.parse(b.cand.startedAt ?? "") < Date.parse(a.cand.startedAt ?? "") ? b : a));
      t.lane = lane;
      t.from = [...first.task.from];
      tips = settleTips(t, [...tips, { key: t.key, lane }]);
    } else {
      t.lane = tips.length ? Math.min(...tips.map((x) => x.lane)) : 0;
      t.from = tips.map((x) => x.key);
      tips = settleTips(t, [{ key: t.key, lane: t.lane }]);
    }
    placed.push({ task: t, cand });
  });
  // 가로 칸: from이 모두 앞 박스이므로 순서대로 정한다
  const colOf = new Map<string, number>();
  const used = new Set<string>();
  for (const t of tasks) {
    let col = t.from.length ? Math.max(...t.from.map((k) => colOf.get(k) ?? 0)) + 1 : 0;
    while (used.has(`${col}:${t.lane}`)) col++;
    t.col = col;
    colOf.set(t.key, col);
    used.add(`${col}:${t.lane}`);
  }
  return tasks;
}

/** 총괄의 실제 활동 기록 (실행 중 스트림에서 모아 화면으로 올린다, 저장하지 않는다) */
export interface AutoActivity {
  /** 첫 팀원 호출·직접 수정 전에 읽기·검색 등 다른 도구를 썼다 */
  researched: boolean;
  /** 팀원을 불렀다 (Agent 호출 또는 SendMessage 다시 부르기 1회 이상) */
  agents: boolean;
  /** 총괄이 Edit/Write/MultiEdit/NotebookEdit을 직접 썼다 */
  leadEdited: boolean;
  /** 총괄이 마지막으로 쓴 도구 종류 */
  latest: "research" | "agent" | "edit" | "other";
  /** 팀원을 불렀고 (다시 부른 호출 포함) 지금 모두 끝난 상태 (총괄이 마무리 답을 쓰는 중이거나 쓴 뒤) */
  wrapping: boolean;
  /** 실행이 오류·중지로 끝났다 */
  failed?: boolean;
}

/**
 * 작업 박스: 조사 → 팀원 호출(호출 순서대로 하나씩, 박스 제목 = 맡은 일, 아래에 그 팀원) → 직접 수정 → 정리.
 * 실제로 일한 경우(팀원 호출 또는 직접 수정)만 만든다. 실행이 끝나면 아직 doing인 박스는 done(오류·중지면 unfinished)이 된다.
 */
export function buildAutoTasks(auto: AutoActivity, candidates: FlowCandidate[], running: boolean): FlowTask[] {
  if (!auto.agents && !auto.leadEdited) return [];
  const open: BoxState = running ? "doing" : auto.failed ? "unfinished" : "done";
  const tasks: FlowTask[] = [];
  if (auto.researched) tasks.push({ key: "a-research", source: "auto", title: "조사", state: "done", members: [], lane: 0, from: [], col: 0 });
  for (const c of candidates) tasks.push({ key: `m${c.id}`, source: "member", title: c.title || c.name, state: c.state, members: [c.id], lane: 0, from: [], col: 0 });
  if (auto.leadEdited) tasks.push({ key: "a-edit", source: "auto", title: "직접 수정", state: auto.latest === "edit" ? open : "done", members: [], lane: 0, from: [], col: 0 });
  if (auto.agents && auto.wrapping) tasks.push({ key: "a-wrap", source: "auto", title: "정리", state: open, members: [], lane: 0, from: [], col: 0 });
  return layoutFlow(tasks, candidates);
}

/**
 * 작업 흐름의 작업 박스 목록 — 늘 실제 활동에서 만든다. 활동 기록(auto)이 없으면(앱을 다시 켠 뒤 저장된 팀 요약 등)
 * 팀원 호출마다 박스 하나(제목 = 맡은 일)만 호출 순서대로 낸다. 일한 게 없으면 빈 목록(총괄 혼자 답한 경우).
 */
export function buildFlowTasks(candidates: FlowCandidate[], auto?: AutoActivity, running = false): FlowTask[] {
  if (auto && (auto.agents || auto.leadEdited)) return buildAutoTasks(auto, candidates, running);
  return layoutFlow(
    candidates.map((c) => ({ key: `m${c.id}`, source: "member" as const, title: c.title || c.name, state: c.state, members: [c.id], lane: 0, from: [] as string[], col: 0 })),
    candidates,
  );
}

/** 팀원 상태 → 작업 박스 상태 */
export function taskStateOf(state: TeamMember["state"]): BoxState {
  if (state === "working" || state === "waking") return "doing";
  if (state === "waiting") return "waiting";
  if (state === "done") return "done";
  if (state === "error") return "unfinished";
  if (state === "stopped") return "stopped";
  return "pending";
}

/** 표시용 본문에서 계획·단계 태그를 지운다. streaming이면 아직 닫히지 않은 태그도 숨긴다 */
export function stripPlanTags(text: string, streaming = false): string {
  const cleaned = text.replace(new RegExp(PLAN_BLOCK, "g"), "").replace(new RegExp(STEP_TAG, "g"), "");
  return (streaming ? cleaned.replace(OPEN_TAIL_RE, "") : cleaned).replace(/\n{3,}/g, "\n\n").trim();
}

/** 걸린 시간 문구: 60초 미만은 초, 그 이상은 분(올림 없이 반올림, 최소 1분), 1시간 넘으면 시간·분 */
export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}초`;
  const min = Math.max(1, Math.round(sec / 60));
  return min < 60 ? `${min}분` : `${Math.floor(min / 60)}시간${min % 60 ? ` ${min % 60}분` : ""}`;
}
