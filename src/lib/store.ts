"use client";

// 도메인별 데이터 접근 훅. 화면은 이 훅만 사용한다.
// 저장 위치를 바꿀 때 화면 코드는 그대로 두고 여기만 수정한다.
//
// 데이터 범위 (클라우드 동기화 기준)
// - 기기 전용: projects, chat:<id>, session:<id>, device — 이 PC의 폴더 경로와 묶여 있어 동기화하지 않는다.
// - 기기 전용(화면): ui(사이드바·패널 너비), setup(첫 실행 설정).
// - 동기화 대상: memories — 개인 취향 등 AI가 관리하는 글 한 덩어리. prefs — 테마.
//   Google Drive 폴더로 모든 PC와 양방향 동기화한다 (memory-sync.ts, 나중에 쓴 쪽이 이김).

import { useCallback, useEffect, useMemo } from "react";
import { desktop, isDesktop } from "./desktop";
import { trimBeforePreviousBoundary } from "./chat-trim";
import { claudeRecordsTarget } from "./claude-records";
import { migrateProjects } from "./legacy";
import { addPctSample, getPctSamples, PCT_SEED, runCost, setPctSamples, withModelSeen, type CostMark, type ModelSeen, type PctSamples } from "./models";
import { mergeRoles, migrateMemberModels, removeRole, setRoleModel, type RosterRole } from "./team-roster";
import { EMPTY_TEAM_CHAT, type TeamChatData } from "./team-thread";
import { EMPTY_MEMORY, normalizeMemory } from "./memory-merge";
import type { LearnedMemory } from "./memory-prompt";
import { learnMemory, migrateMemoryStorage } from "./memory-store";
import { getStored, newId, removeStored, setStored, useStoredState, whenStorageReady } from "./storage";
import type { AgentId, ChatMessage, Project } from "./types";

const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_PROJECTS: Project[] = [];
const EMPTY_SESSIONS: Partial<Record<AgentId, string>> = {};
const chatKey = (projectId: string) => `chat:${projectId}`;
/** 에이전트별 대화 세션 ID (Claude Code --resume 용). 대화를 지우면 함께 지운다. */
const sessionKey = (projectId: string) => `session:${projectId}`;
/** 총괄이 만든 역할 명단 (프로젝트별, 이 PC 전용) */
const teamKey = (projectId: string) => `team:${projectId}`;
const EMPTY_ROSTER: RosterRole[] = [];
/** 팀원별 대화 스레드 (프로젝트별, 이 PC 전용). 총괄 스레드는 chat:<id>를 그대로 쓴다 */
const teamChatKey = (projectId: string) => `team-chat:${projectId}`;
/** 직전 실행의 세션 누적 비용 (답변 하나의 비용을 계산하는 데 쓴다) */
const costKey = (projectId: string) => `run-cost:${projectId}`;

const EMPTY_SEEN: ModelSeen = {};

/** 세션 % 추정 비율의 누적 합 (이 PC 전용). 앱을 켤 때 한 번 읽고, 답변이 저장될 때마다 더한다 */
const PCT_KEY = "pct-samples";

function loadPctSamples() {
  setPctSamples(getStored<PctSamples>(PCT_KEY, PCT_SEED));
}

function recordPctSample(stats: { costUsd?: number; sessionPct?: number } | undefined) {
  const prev = getPctSamples();
  const next = addPctSample(prev, stats);
  if (next === prev) return;
  setPctSamples(next);
  setStored(PCT_KEY, next);
}

/** 실행 때 본 모델 ID 기록 (별칭 → 실제 ID). 이 PC 전용 — 모델 선택 화면에 "Opus 5.5"를 보이는 데 쓴다 */
export function useModelSeen(): ModelSeen {
  return useStoredState<ModelSeen>("model-seen", EMPTY_SEEN)[0];
}

export function rememberModel(id: string | undefined) {
  const prev = getStored<ModelSeen>("model-seen", EMPTY_SEEN);
  const next = withModelSeen(prev, id);
  if (next !== prev) setStored("model-seen", next);
}

export function useProjects() {
  const [projects, setProjects] = useStoredState<Project[]>("projects", EMPTY_PROJECTS);

  const createProject = useCallback(
    (input: Omit<Project, "id" | "createdAt">) => {
      const project: Project = { id: newId(), createdAt: new Date().toISOString(), ...input };
      setProjects((prev) => [project, ...prev]);
      return project;
    },
    [setProjects],
  );

  const updateProject = useCallback(
    (id: string, patch: Partial<Omit<Project, "id">>) => {
      setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
    },
    [setProjects],
  );

  const deleteProject = useCallback(
    (id: string) => {
      // 지우기 전에 Claude Code 기록 위치를 정한다 (같은 폴더를 쓰는 다른 프로젝트가 남아 있으면 지우지 않는다)
      const records = claudeRecordsTarget(getStored<Project[]>("projects", EMPTY_PROJECTS), id);
      setProjects((prev) => prev.filter((p) => p.id !== id));
      removeStored(chatKey(id));
      removeStored(sessionKey(id));
      removeStored(teamKey(id));
      removeStored(teamChatKey(id));
      removeStored(costKey(id));
      // 개인 메모 폴더도 지운다 (기다리지 않고, 실패는 기록만 한다)
      if (isDesktop()) void desktop.memoDelete(id).catch((error) => console.error("[memo] 삭제 실패", error));
      // Claude Code가 그 폴더에 남긴 대화 기록도 지운다 (memory 폴더는 남긴다. 기다리지 않고, 실패는 기록만 한다)
      if (isDesktop() && records) void desktop.claudeRecordsDelete(records.path, records.hostId).catch((error) => console.error("[claude] 대화 기록 삭제 실패", error));
    },
    [setProjects],
  );

  return { projects, createProject, updateProject, deleteProject };
}

/** 지금 저장된 팀 명단 (실행을 시작하는 순간에 읽는다) */
export function getTeamRoster(projectId: string): RosterRole[] {
  return getStored<RosterRole[]>(teamKey(projectId), EMPTY_ROSTER);
}

export function useTeamRoster(projectId: string) {
  const [roster, setRoster] = useStoredState<RosterRole[]>(teamKey(projectId), EMPTY_ROSTER);
  const addRoles = useCallback((roles: RosterRole[]) => setRoster((prev) => mergeRoles(prev, roles)), [setRoster]);
  const deleteRole = useCallback((name: string) => setRoster((prev) => removeRole(prev, name)), [setRoster]);
  const setModel = useCallback((name: string, model: string) => setRoster((prev) => setRoleModel(prev, name, model)), [setRoster]);
  // 예전 프로젝트의 개발·테스트 모델 설정을 같은 이름의 역할로 한 번 옮기고 지운다
  useEffect(() => {
    if (!roster.length) return;
    const projects = getStored<Project[]>("projects", EMPTY_PROJECTS);
    const project = projects.find((p) => p.id === projectId);
    if (!project?.memberModels) return;
    const moved = migrateMemberModels(roster, project.memberModels);
    if (moved !== roster) setRoster(moved);
    setStored(
      "projects",
      projects.map((p) => (p.id === projectId ? { ...p, memberModels: undefined } : p)),
    );
  }, [roster, projectId, setRoster]);
  return { roster, addRoles, deleteRole, setModel };
}

/**
 * 실행 결과의 세션 누적 비용을 이번 실행 하나의 비용으로 바꾸고, 다음 실행을 위해 누적값을 기억한다.
 * resumedFrom: 이번 실행이 이어받은 세션 ID. 결과에 비용이나 세션 ID가 없으면(중지 등) 기록을 그대로 둔다
 */
export function takeRunCost(projectId: string, totalUsd: number | undefined, sessionId: string | undefined, resumedFrom: string | undefined): number | undefined {
  if (totalUsd === undefined) return undefined;
  const cost = runCost(totalUsd, resumedFrom, getStored<CostMark | null>(costKey(projectId), null) ?? undefined);
  if (sessionId) setStored<CostMark>(costKey(projectId), { sessionId, totalUsd });
  return cost;
}

export function getTeamChat(projectId: string): TeamChatData {
  return getStored<TeamChatData>(teamChatKey(projectId), EMPTY_TEAM_CHAT);
}

export function saveTeamChat(projectId: string, data: TeamChatData) {
  // 새로 생긴 팀원 보고만 비율 누적에 더한다
  const seen = new Set(Object.values(getTeamChat(projectId).threads).flatMap((t) => t.messages.map((m) => m.id)));
  for (const t of Object.values(data.threads)) for (const m of t.messages) if (!seen.has(m.id)) recordPctSample(m);
  setStored(teamChatKey(projectId), data);
}

export function useTeamChat(projectId: string) {
  const [data, setData] = useStoredState<TeamChatData>(teamChatKey(projectId), EMPTY_TEAM_CHAT);
  const update = useCallback((change: (prev: TeamChatData) => TeamChatData) => setData((prev) => change(prev)), [setData]);
  return { data, update };
}

export function useChat(projectId: string) {
  const [messages, setMessages] = useStoredState<ChatMessage[]>(chatKey(projectId), EMPTY_MESSAGES);

  const addMessage = useCallback(
    (msg: Omit<ChatMessage, "id" | "createdAt">): string => {
      recordPctSample(msg.stats);
      const id = newId();
      setMessages((prev) => {
        const next = [...prev, { ...msg, id, createdAt: new Date().toISOString() }];
        // 요약 경계가 생기면 이전 경계 앞의 대화를 지운다 (공통 메모리 학습은 턴마다 끝나므로 지금까지의 대화는 모두 처리된 것)
        if (!msg.compactBoundary) return next;
        return trimBeforePreviousBoundary(next, new Date().toISOString());
      });
      return id;
    },
    [setMessages],
  );

  /** 저장된 메시지에 통계·참고 사항을 덧붙인다 (실행 중 굳힌 마지막 답에 마지막 결과를 붙일 때 쓴다) */
  const patchMessage = useCallback(
    (id: string, patch: Partial<Pick<ChatMessage, "stats" | "notes" | "compactBoundary">>) => {
      recordPctSample(patch.stats);
      setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch } : m)));
    },
    [setMessages],
  );

  const [sessions, setSessions] = useStoredState(sessionKey(projectId), EMPTY_SESSIONS);

  const setSession = useCallback(
    (agent: AgentId, sessionId: string) => setSessions((prev) => ({ ...prev, [agent]: sessionId })),
    [setSessions],
  );

  const clear = useCallback(() => {
    setMessages([]);
    removeStored(sessionKey(projectId));
  }, [setMessages, projectId]);

  return { messages, addMessage, patchMessage, sessions, setSession, clear };
}

/**
 * 공통 메모리(글 한 덩어리). 화면에서는 읽기만 하고, 고치는 것은 턴마다 학습(memory-turn.ts, Haiku)뿐이다.
 * 동기화는 memory-sync.ts가 이 데이터를 기준으로 백그라운드에서 처리한다.
 */
export function useMemories() {
  const [stored] = useStoredState<unknown>("memories", null);
  const memory = useMemo(() => normalizeMemory(stored) ?? EMPTY_MEMORY, [stored]);
  return { memory };
}

/** 학습 항목을 공통 메모리에 반영 (훅 밖 — 턴마다 학습에서 사용). 저장 직전 Drive 최신본을 받아 그 위에 적용한다. 바뀐 항목 수 */
export async function learnIntoStore(items: LearnedMemory[]): Promise<number> {
  const changed = await learnMemory(items);
  return changed;
}

// ── 이전 버전 데이터 정리 (앱 시작 시 한 번) ──

/** 시연용 샘플 프로젝트와 그 대화 기록을 지우고, 다른 에이전트로 지정된 프로젝트를 Claude Code로 바꾼다 (legacy.ts). 메모리는 건드리지 않는다. */
export async function cleanupLegacyData() {
  await whenStorageReady();
  loadPctSamples();
  migrateMemoryStorage();
  const result = migrateProjects(getStored<Project[]>("projects", EMPTY_PROJECTS));
  if (!result.changed) return;
  setStored("projects", result.projects);
  for (const id of result.removedIds) {
    removeStored(chatKey(id));
    removeStored(sessionKey(id));
  }
}
