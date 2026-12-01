// 팀 명단: 총괄이 실제로 부른 팀원을 프로젝트별로 기억해 다음 실행에 다시 넘긴다 (rolesFromRun이 실행 기록에서 채운다).
// 옛 대화에는 총괄이 쓰던 `<aiws-role …>…</aiws-role>` 태그가 남아 있을 수 있어 화면에서만 숨긴다(stripRoleTags).
// (순수 함수, 외부 의존 없음 — node로 직접 테스트 가능)

import { numberRoles, type TeamAccess, type TeamMember } from "./team-status.ts";

export const ROLE_NAME_MAX = 20;
export const ROLE_GUIDE_MAX = 200;
export const ROSTER_MAX = 12;

export interface RosterRole {
  name: string;
  access: TeamAccess;
  /** 역할 지침 한 문장 */
  guide: string;
  /** 이 팀원이 쓸 모델 (없으면 sonnet) */
  model?: RoleModel;
}

export type RoleModel = "sonnet" | "opus";

export function roleModel(role: { model?: unknown }): RoleModel {
  return role.model === "opus" ? "opus" : "sonnet";
}

const ROLE_RE = /<aiws-role(?:\s+[a-z]+="[^"]*")+\s*>[\s\S]*?<\/aiws-role>/g;
// 스트리밍 중 아직 닫히지 않은 태그(`<aiws-role name="`부터 끝까지)와 글 끝에 걸린 태그 앞부분(`<aiws-r` 등)을 숨긴다
const OPEN_TAIL_RE = /<aiws-role\s+[a-z]+=[\s\S]*$|<aiws-role(?:\s+[a-z]*)?\s*$|<(?:a(?:i(?:w(?:s(?:-(?:r(?:o(?:l)?)?)?)?)?)?)?)?$/;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 입력 한 건을 검증해 명단 항목으로. 이름·지침이 비었으면 null, 길면 한도에서 자른다 */
export function normalizeRole(input: { name?: unknown; access?: unknown; guide?: unknown; model?: unknown }): RosterRole | null {
  const name = oneLine(String(input.name ?? "")).slice(0, ROLE_NAME_MAX);
  const guide = oneLine(String(input.guide ?? "")).slice(0, ROLE_GUIDE_MAX);
  if (!name || !guide) return null;
  const role: RosterRole = { name, access: input.access === "reviewer" ? "reviewer" : "member", guide };
  if (input.model !== undefined) role.model = roleModel(input);
  return role;
}

/** 옛 대화에 남은 `<aiws-role …>…</aiws-role>` 태그를 화면용 글에서 지운다 (표시 전용). streaming이면 아직 닫히지 않은 태그도 숨긴다 */
export function stripRoleTags(text: string, streaming = false): string {
  const cleaned = text.replace(ROLE_RE, "");
  return (streaming ? cleaned.replace(OPEN_TAIL_RE, "") : cleaned).replace(/\n{3,}/g, "\n\n").trim();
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
    const role = normalizeRole({ name, access: m.access, guide, model });
    if (role) out.set(name, role);
  });
  return [...out.values()];
}

/** 한 역할의 모델을 바꾼다 */
export function setRoleModel(roster: RosterRole[], name: string, model: unknown): RosterRole[] {
  return roster.map((r) => (r.name === name ? { ...r, model: roleModel({ model }) } : r));
}

/** 예전 프로젝트의 개발·테스트 모델 설정을 같은 이름의 명단 역할로 옮긴다. 옮길 것이 없으면 같은 명단을 돌려준다 */
export function migrateMemberModels(roster: RosterRole[], old: { dev?: string; test?: string } | undefined): RosterRole[] {
  if (!old) return roster;
  let next = roster;
  if (old.dev) next = next.map((r) => (r.name === "개발 담당" && !r.model ? { ...r, model: roleModel({ model: old.dev }) } : r));
  if (old.test) next = next.map((r) => (r.name === "테스트 담당" && !r.model ? { ...r, model: roleModel({ model: old.test }) } : r));
  return next;
}

export function removeRole(roster: RosterRole[], name: string): RosterRole[] {
  return roster.filter((r) => r.name !== name);
}

/** 다음 실행 때 총괄에게 넘기는 현재 팀 명단 안내. 명단이 비었으면 빈 문자열 */
export function rosterPrompt(roster: RosterRole[], wakeIds?: Record<string, string>): string {
  if (!roster.length) return "";
  const lines = roster.map((r) => {
    const id = wakeIds?.[r.name];
    return `- ${r.name} (${r.access}, model: ${roleModel(r)}${id ? `, id: ${id}` : ""}): ${r.guide}`;
  });
  return [
    "<aiws-team>",
    "이전에 만든 팀원 명단입니다. 같은 종류의 일에는 같은 팀원을 다시 씁니다. id가 있는 팀원은 먼저 SendMessage(to=id)로 이어서 시키세요(SendMessage가 없으면 ToolSearch로 불러옵니다). 팀원이 앞선 작업을 기억하므로 새 지시만 보냅니다. id가 없거나 SendMessage가 실패하면 같은 이름·지침과 명단의 model로 Agent를 다시 부릅니다. Agent를 부를 때는 항상 model을 넘깁니다.",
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
