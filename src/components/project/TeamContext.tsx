"use client";

// 팀 상태 공유: 채팅(ChatPanel)이 실행 중인 팀 상태를 올리면 위쪽 조직도(OrgChart)가 읽고,
// 조직도에서 고른 대화 상대(target)를 채팅이 읽는다. 프로젝트 화면마다 하나씩 만든다.

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { ActivityItem, TeamSummary } from "@/lib/types";
import type { TeamMember } from "@/lib/team-status";
import type { AutoActivity } from "@/lib/team-plan";

export interface LiveTeam {
  members: TeamMember[];
  /** 팀원 활동 상세 (by = 팀원 id) */
  activity: ActivityItem[];
  /** 총괄이 실행 중인지 (팀원이 일하는 동안도 true) */
  running: boolean;
  /** 총괄 자신의 요청이 허락을 기다리는지 */
  leadWaiting: boolean;
  /** 총괄이 실제로 실행된 모델 ID (실행 중 또는 마지막 실행) */
  leadModel?: string;
  /** 작업 박스를 만드는 총괄 활동 (이번 실행 또는 방금 끝난 실행, 앱을 다시 켜면 없음) */
  auto?: AutoActivity;
  /** 이 대화의 마지막 사용자 요청 글과 보낸 시각(ISO) — 작업 흐름 패널의 요청 노드 */
  request?: string;
  requestAt?: string;
  /** 앱을 다시 켠 뒤처럼 members가 비었을 때 마지막 총괄 답변에 저장된 팀 요약 — 작업 박스 복원용 */
  summary?: TeamSummary[];
}

const EMPTY: LiveTeam = { members: [], activity: [], running: false, leadWaiting: false };

interface TeamCtlValue {
  publish: (next: LiveTeam) => void;
  /** 지금 대화 상대: null = 총괄, 아니면 팀원 역할 이름 */
  target: string | null;
  setTarget: (target: string | null) => void;
  /** 스레드에서 이동해 보여 줄 메시지 id */
  focusMessage: string | null;
  openThread: (role: string, messageId?: string) => void;
  /** 다른 대화를 보는 동안 총괄 스레드에 온 새 답변 수 */
  leadUnread: number;
  bumpLeadUnread: () => void;
  /** 다른 화면(지침 칸 등)이 프로젝트 채팅에 사용자 메시지를 대신 보내 달라고 맡긴 글 (ChatPanel이 가져가서 비운다) */
  chatRequest: string | null;
  sendToChat: (text: string) => void;
  clearChatRequest: () => void;
}

// live(스트림마다 바뀜)와 나머지(대화 상대 등)를 두 컨텍스트로 나눠, 대화 상대만 보는 곳이 live 갱신에 다시 그려지지 않게 한다
const LiveCtx = createContext<LiveTeam>(EMPTY);
const Ctx = createContext<TeamCtlValue>({
  publish: () => {},
  target: null,
  setTarget: () => {},
  focusMessage: null,
  openThread: () => {},
  leadUnread: 0,
  bumpLeadUnread: () => {},
  chatRequest: null,
  sendToChat: () => {},
  clearChatRequest: () => {},
});

export function TeamProvider({ children }: { children: ReactNode }) {
  const [live, setLive] = useState<LiveTeam>(EMPTY);
  const [target, setTargetState] = useState<string | null>(null);
  const [focusMessage, setFocusMessage] = useState<string | null>(null);
  const [leadUnread, setLeadUnread] = useState(0);
  const publish = useCallback((next: LiveTeam) => setLive(next), []);
  const setTarget = useCallback((next: string | null) => {
    setTargetState(next);
    setFocusMessage(null);
    if (next === null) setLeadUnread(0);
  }, []);
  const openThread = useCallback((role: string, messageId?: string) => {
    setTargetState(role);
    setFocusMessage(messageId ?? null);
  }, []);
  const bumpLeadUnread = useCallback(() => setLeadUnread((n) => n + 1), []);
  const [chatRequest, setChatRequest] = useState<string | null>(null);
  const sendToChat = useCallback((text: string) => setChatRequest(text), []);
  const clearChatRequest = useCallback(() => setChatRequest(null), []);
  const value = useMemo(
    () => ({ publish, target, setTarget, focusMessage, openThread, leadUnread, bumpLeadUnread, chatRequest, sendToChat, clearChatRequest }),
    [publish, target, setTarget, focusMessage, openThread, leadUnread, bumpLeadUnread, chatRequest, sendToChat, clearChatRequest],
  );
  return (
    <Ctx.Provider value={value}>
      <LiveCtx.Provider value={live}>{children}</LiveCtx.Provider>
    </Ctx.Provider>
  );
}

/** live를 뺀 나머지(대화 상대·스레드 이동 등) — live 갱신에는 다시 그려지지 않는다 */
export const useTeamCtl = () => useContext(Ctx);
export const useTeamLive = () => useContext(LiveCtx);

export function useTeam() {
  const ctl = useContext(Ctx);
  const live = useContext(LiveCtx);
  return useMemo(() => ({ ...ctl, live }), [ctl, live]);
}
