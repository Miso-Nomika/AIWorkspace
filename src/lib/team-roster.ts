// 팀 명단: 총괄이 실제로 부른 팀원을 프로젝트별로 기억해 다음 실행에 다시 넘긴다 (rolesFromRun이 실행 기록에서 채운다).
// (순수 함수, 외부 의존 없음 — node로 직접 테스트 가능)

import { numberRoles, type TeamMember } from "./team-status.ts";

export const ROLE_NAME_MAX = 20;
export const ROLE_GUIDE_MAX = 200;
export const ROSTER_MAX = 12;

export interface RosterRole {
  name: string;
  /** 역할 지침 한 문장 */
  guide: string;
  /** 이 팀원이 쓸 모델 (없으면 sonnet) */
  model?: RoleModel;
}

export type RoleModel = "sonnet" | "opus";

export function roleModel(role: { model?: unknown }): RoleModel {
  return role.model === "opus" ? "opus" : "sonnet";
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 입력 한 건을 검증해 명단 항목으로. 이름·지침이 비었으면 null, 길면 한도에서 자른다 */
export function normalizeRole(input: { name?: unknown; guide?: unknown; model?: unknown }): RosterRole | null {
  const name = oneLine(String(input.name ?? "")).slice(0, ROLE_NAME_MAX);
  const guide = oneLine(String(input.guide ?? "")).slice(0, ROLE_GUIDE_MAX);
  if (!name || !guide) return null;
  const role: RosterRole = { name, guide };
  if (input.model !== undefined) role.model = roleModel(input);
  return role;
}

/** 명단에 새 역할을 합친다. 같은 이름은 지침·등급을 갱신하고, 한도(12개)를 넘는 새 역할은 버린다 */
export function mergeRoles(roster: RosterRole[], incoming: RosterRole[]): RosterRole[] {
  const next = roster.map((r) => ({ ...r }));
  for (const role of incoming) {
    const i = next.findIndex((r) => r.name === role.name);
    if (i >= 0) {
      const model = role.model ?? next[i].model;
      next[i] = model ? { ...role, model } : { ...role };
    }
    else if (next.length < ROSTER_MAX) next.push({ ...role });
  }
  return next;
}

/**
 * 이번 실행에서 일한 팀원 중 명단에 없는 것을 명단 항목으로 (다시 켠 뒤에도 팀원 열에 남게).
 * 이름은 스레드 이름(같은 역할이 여럿이면 번호 포함). 지침 = 맡은 일(없으면 임무 글, 그것도 없으면 "총괄이 만든 팀원"),
 * 모델 = 실제로 쓴 모델이 opus·sonnet이면 그것, 아니면 sonnet. 이미 명단에 있는 이름은 건드리지 않는다.
 */
export function rolesFromRun(roster: RosterRole[], members: TeamMember[]): RosterRole[] {
  const names = numberRoles(members);
  const known = new Set(roster.map((r) => r.name));
  const out = new Map<string, RosterRole>();
  members.forEach((m, i) => {
    const name = names[i];
    if (known.has(name) || out.has(name)) return; // 다시 부른 호출은 처음 호출의 맡은 일·모델을 쓴다
    const guide = m.title.trim() || m.mission?.trim() || "총괄이 만든 팀원";
    const model: RoleModel = /opus/i.test(m.model ?? "") ? "opus" : "sonnet";
    const role = normalizeRole({ name, guide, model });
    if (role) out.set(name, role);
  });
  return [...out.values()];
}

/** 한 역할의 모델을 바꾼다 */
export function setRoleModel(roster: RosterRole[], name: string, model: unknown): RosterRole[] {
  return roster.map((r) => (r.name === name ? { ...r, model: roleModel({ model }) } : r));
}

export function removeRole(roster: RosterRole[], name: string): RosterRole[] {
  return roster.filter((r) => r.name !== name);
}

/** 다음 실행 때 총괄에게 넘기는 현재 팀 명단 안내. 명단이 비었으면 빈 문자열 */
export function rosterPrompt(roster: RosterRole[], wakeIds?: Record<string, string>): string {
  if (!roster.length) return "";
  const lines = roster.map((r) => {
    const id = wakeIds?.[r.name];
    return `- ${r.name} (model: ${roleModel(r)}${id ? `, id: ${id}` : ""}) 마지막 작업: ${r.guide}`;
  });
  return [
    "<aiws-team>",
    "이전에 만든 팀원 명단입니다. id가 있는 팀원은 SendMessage(to=id)로 이어 시키고, id가 없거나 실패하면 같은 이름·model로 새로 부릅니다.",
    ...lines,
    "</aiws-team>",
  ].join("\n");
}

/** 명단이 있을 때만 사용자 말 앞에 붙인다 */
export function withRosterPrompt(prompt: string, roster: RosterRole[], wakeIds?: Record<string, string>): string {
  const note = rosterPrompt(roster, wakeIds);
  return note ? `${note}

${prompt}` : prompt;
}

/** 프로젝트별로 마지막에 보낸 명단 글과 그때의 요약 경계 (앱을 다시 켜면 비어 다시 붙인다) */
const lastSent = new Map<string, { text: string; boundary: string }>();

/**
 * 이번 턴에 붙일 명단 글. 세션 첫 턴(sessionId 없음) · 처음 보내는 턴 · 명단 글(이름·id·model·마지막 작업)이 직전과 달라진 턴 ·
 * 자동 요약(boundary가 바뀜) 뒤 첫 턴에만 글을 돌려주고(마지막에 보낸 글로 기억), 나머지는 빈 문자열. 명단이 비었으면 빈 문자열.
 */
export function rosterForTurn(projectId: string, roster: RosterRole[], wakeIds: Record<string, string> | undefined, sessionId: string | undefined, boundary: string): string {
  const text = rosterPrompt(roster, wakeIds);
  if (!text) return "";
  const last = lastSent.get(projectId);
  if (sessionId && last && last.text === text && last.boundary === boundary) return "";
  lastSent.set(projectId, { text, boundary });
  return text;
}

/** 이미 정한 명단 글을 사용자 말 앞에 붙인다 (비었으면 그대로) */
export function prependRoster(note: string, prompt: string): string {
  return note ? `${note}\n\n${prompt}` : prompt;
}

/** 테스트용: 기억한 명단 글을 비운다 */
export function resetRosterSent() {
  lastSent.clear();
}
