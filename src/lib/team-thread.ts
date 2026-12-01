// 팀원별 대화 스레드: 총괄이 팀원에게 내린 임무·팀원의 보고·사용자가 팀원에게 직접 보낸 말만 저장한다.
// (팀원의 도구 기록·중간 글·스트림 원문은 저장하지 않는다. 순수 함수 — node로 직접 테스트 가능)

import type { TeamLink, TeamSummary } from "./types";
import { numberRoles, teamStateLabel, type TeamAccess, type TeamMember } from "./team-status.ts";

export const THREAD_MAX_MESSAGES = 200;
export const MESSAGE_MAX_CHARS = 8000;

export interface TeamMessage {
  id: string;
  /** user=사용자가 팀원에게 직접, lead=총괄이 맡긴 임무, member=팀원의 보고 */
  from: "user" | "lead" | "member";
  content: string;
  createdAt: string;
  model?: string;
  /** 팀원이 고친 파일 경로 (최대 20개) */
  files?: string[];
  status?: "done" | "error";
  /** relay=깨워서 이어감, respawn=이전 대화를 이어갈 수 없어 같은 역할로 새로 부름 */
  via?: "relay" | "respawn";
  /** 비용·시간 (전달 턴의 것) */
  durationMs?: number;
  costUsd?: number;
  /** 5시간 세션 사용률 증가분(%p, 근사치) */
  sessionPct?: number;
}

export interface TeamThread {
  access: TeamAccess;
  /** 이 팀원을 다시 깨울 때 쓰는 식별자 */
  agentId?: string;
  /** 처음 `Agent`를 부른 tool_use id — 깨울 때 팀원 이벤트를 알아보는 데 쓴다 */
  toolUseId?: string;
  /** agentId를 만든 총괄 세션 — 지금 세션과 다르면 agentId는 쓸 수 없다 */
  leadSessionId?: string;
  lastModel?: string;
  /** 사용자가 마지막으로 읽은 시각 (이후 팀원 메시지가 "새 답변") */
  readAt: string;
  /** 입력 중 글 */
  draft: string;
  messages: TeamMessage[];
}

export interface TeamChatData {
  threads: Record<string, TeamThread>;
  /** 총괄 스레드를 마지막으로 읽은 시각 */
  leadReadAt?: string;
}

export const EMPTY_TEAM_CHAT: TeamChatData = { threads: {} };

const clipText = (text: string) => (text.length > MESSAGE_MAX_CHARS ? `${text.slice(0, MESSAGE_MAX_CHARS)}…` : text);

function withMessages(data: TeamChatData, role: string, access: TeamAccess, add: TeamMessage[], patch: Partial<TeamThread> = {}): TeamChatData {
  const old = data.threads[role] ?? { access, readAt: "", draft: "", messages: [] };
  const messages = [...old.messages, ...add].slice(-THREAD_MAX_MESSAGES);
  return { ...data, threads: { ...data.threads, [role]: { ...old, ...patch, messages } } };
}

/** 한 번의 실행에서 일한 팀원들을 스레드에 기록하고, 총괄 답변에 붙일 요약·링크를 돌려준다 */
export function recordTeamRun(
  data: TeamChatData,
  members: TeamMember[],
  ctx: { now: string; leadSessionId?: string; newId: () => string },
): { data: TeamChatData; summaries: TeamSummary[]; links: TeamLink[] } {
  const names = numberRoles(members);
  const summaries: TeamSummary[] = [];
  const links: TeamLink[] = [];
  let next = data;
  members.forEach((m, i) => {
    const name = names[i];
    const status: "done" | "error" | "working" | "stopped" = m.state === "error" ? "error" : m.state === "done" ? "done" : m.state === "stopped" ? "stopped" : "working";
    summaries.push({ role: name, of: name, access: m.access, title: m.title, status, model: m.model, toolCount: m.toolCount, ...(m.startedAt ? { startedAt: m.startedAt } : {}), ...(m.endedAt ? { endedAt: m.endedAt } : {}) });
    const add: TeamMessage[] = [];
    if (m.mission) add.push({ id: ctx.newId(), from: "lead", content: clipText(m.mission), createdAt: ctx.now });
    const reportId = ctx.newId();
    add.push({
      id: reportId,
      from: "member",
      content: clipText(m.report || (status === "error" ? "(작업을 마치지 못했습니다)" : status === "stopped" ? "(작업이 중단되었습니다)" : "(보고 없음)")),
      createdAt: ctx.now,
      model: m.model,
      files: m.files.length ? m.files.slice(0, 20) : undefined,
      status: status === "error" ? "error" : "done",
    });
    next = withMessages(next, name, m.access, add, { agentId: m.agentId, toolUseId: m.of ?? m.id, leadSessionId: ctx.leadSessionId, lastModel: m.model });
    links.push({ role: name, messageId: reportId, text: `${name} — ${m.title || "작업"} ${status === "error" ? "실패" : status === "stopped" ? teamStateLabel("stopped") : "완료"}` });
  });
  return { data: next, summaries, links };
}

/** 사용자가 팀원에게 직접 보낸 말 */
export function addUserMessage(data: TeamChatData, role: string, id: string, content: string, now: string): TeamChatData {
  const access = data.threads[role]?.access ?? "member";
  return withMessages(data, role, access, [{ id, from: "user", content: clipText(content), createdAt: now }], { draft: "" });
}

/** 전달 결과(팀원의 답 또는 실패 안내)를 스레드에 더한다 */
export function addRelayReply(
  data: TeamChatData,
  role: string,
  reply: Omit<TeamMessage, "from">,
  patch: Partial<Pick<TeamThread, "agentId" | "toolUseId" | "leadSessionId" | "lastModel">> = {},
): TeamChatData {
  const access = data.threads[role]?.access ?? "member";
  return withMessages(data, role, access, [{ ...reply, from: "member", content: clipText(reply.content) }], patch);
}

/** 역할을 지울 때 그 역할의 스레드("개발 담당", "개발 담당 2" …)를 함께 지운다 */
export function removeRoleThreads(data: TeamChatData, role: string): TeamChatData {
  const keep = Object.entries(data.threads).filter(([name]) => !(name === role || (name.startsWith(`${role} `) && /^\d+$/.test(name.slice(role.length + 1)))));
  return keep.length === Object.keys(data.threads).length ? data : { ...data, threads: Object.fromEntries(keep) };
}

export function setDraft(data: TeamChatData, role: string, draft: string): TeamChatData {
  const thread = data.threads[role];
  if (!thread || thread.draft === draft) return data;
  return { ...data, threads: { ...data.threads, [role]: { ...thread, draft } } };
}

export function markRead(data: TeamChatData, role: string, now: string): TeamChatData {
  const thread = data.threads[role];
  if (!thread || (thread.messages.at(-1)?.createdAt ?? "") <= thread.readAt) return data;
  return { ...data, threads: { ...data.threads, [role]: { ...thread, readAt: now } } };
}

/** 읽지 않은 팀원 메시지 수 */
export function unreadCount(thread: TeamThread | undefined): number {
  if (!thread) return 0;
  return thread.messages.filter((m) => m.from === "member" && m.createdAt > thread.readAt).length;
}

/** 이 팀원을 지금 총괄 세션에서 깨울 수 있는지 (agentId가 있고 같은 총괄 세션에서 만든 것) */
export function canWake(thread: TeamThread | undefined, leadSessionId: string | undefined): boolean {
  return !!thread?.agentId && !!leadSessionId && thread.leadSessionId === leadSessionId;
}

/** 새로 부를 때 프롬프트에 넘기는 스레드 최근 대화 (최근 6개, 각 500자) */
export function recentContext(thread: TeamThread | undefined, limit = 6, chars = 500): string {
  const label = { user: "사용자", lead: "총괄", member: "팀원" } as const;
  return (thread?.messages ?? [])
    .slice(-limit)
    .map((m) => `[${label[m.from]}] ${m.content.length > chars ? `${m.content.slice(0, chars)}…` : m.content}`)
    .join("\n");
}
