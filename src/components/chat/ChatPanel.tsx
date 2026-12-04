"use client";

import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, FileText, ImagePlus, Loader2, SendHorizontal, ShieldCheck, Square, X } from "lucide-react";
import { Markdown } from "./Markdown";
import { PermissionPrompt } from "./PermissionPrompt";
import { playChatDoneSound } from "@/lib/notify-sound";
import { useAgentStatuses } from "@/lib/agent-status";
import { getAgent } from "@/lib/agents";
import {
  PERMISSION_HINTS,
  PERMISSION_LABELS,
  needsUserAnswer,
  type AgentProgress,
  type AgentRun,
  type PermissionDecision,
  type PermissionRequest,
  type ProjectBackend,
} from "@/lib/backend";
import { docUpdates } from "@/lib/doc-updates";
import { errorMessage } from "@/lib/desktop";
import { helpText, matchSlash, parseSlash, planPrompt, type SlashAction } from "@/lib/slash-commands";
import { MAX_ATTACHMENTS, isImageFile, prepareImage, type ImageAttachment } from "@/lib/image-attach";
import { LEAD_MODEL_CHOICES, formatCost, formatRunStats, pickLeadModel, sessionPctTip } from "@/lib/models";
import { getTeamChat, getTeamRoster, rememberModel, saveTeamChat, takeRunCost, useChat, useTeamChat, useTeamRoster } from "@/lib/store";
import { newId } from "@/lib/storage";
import { learnFromTurn } from "@/lib/memory-turn";
import { enabledSkillsOf } from "@/lib/skills-store";
import { enabledMcpOf } from "@/lib/mcp-store";
import { imageGenOf } from "@/lib/image-gen-store";
import { prependRoster, rolesFromRun, rosterForTurn, rosterPrompt } from "@/lib/team-roster";
import { buildRelayPrompt, parseRelayResult } from "@/lib/team-relay";
import { numberRoles, type TeamKnown, type TeamMember, type TeamSeed } from "@/lib/team-status";
import { addRelayReply, addUserMessage, canWake, markRead, recentContext, recordTeamRun, setDraft } from "@/lib/team-thread";
import { useTeam, type LiveTeam } from "@/components/project/TeamContext";
import { ShowOlderButton, TeamSummaryLines, TeamThreadView, VISIBLE_RECENT } from "./TeamThreadView";
import type { ChatMessage, PermissionMode, Project, RunModel } from "@/lib/types";

interface Props {
  project: Project;
  backend: ProjectBackend;
  onPermissionModeChange: (mode: PermissionMode) => void;
  onAllowedToolsChange: (rules: string[]) => void;
  onLeadModelChange: (model: Pick<Project, "leadModel">) => void;
  /** 채팅 확대 비율(%)과 Ctrl+휠 연결 — 확대·축소 막대는 프로젝트 머리줄에 있어 ProjectWorkspace가 쥔다 */
  zoom: number;
  bindZoom: (el: HTMLElement | null) => void;
  /** 팀원이 고친 파일을 뷰어에서 연다 (프로젝트 기준 상대 경로) */
  onOpenFile?: (path: string) => void;
}

interface PendingPermission {
  request: PermissionRequest;
  resolve: (decision: PermissionDecision) => void;
}

export function ChatPanel({ project, backend, onPermissionModeChange, onAllowedToolsChange, onLeadModelChange, zoom, bindZoom: bind, onOpenFile }: Props) {
  const { messages, addMessage, patchMessage, sessions, setSession } = useChat(project.id);
  const { live, publish, target, setTarget, focusMessage, openThread, bumpLeadUnread } = useTeam();
  const { data: teamData, update: updateTeamChat } = useTeamChat(project.id);
  // 마지막 실행의 팀 상태 — 다음 요청을 보내기 전까지 조직도에 완료 상태로 남긴다
  const [lastTeam, setLastTeam] = useState<Pick<LiveTeam, "members" | "activity" | "leadModel" | "auto">>({ members: [], activity: [] });
  const agents = useAgentStatuses();
  const [input, setInput] = useState("");
  const [run, setRun] = useState<AgentRun | null>(null);
  const [progress, setProgress] = useState<AgentProgress | null>(null);
  // 실행 중 사용자가 보낸 메시지 앞에서 이미 저장 메시지로 굳힌 몫 (글자 수·내 활동 개수) — 실시간 말풍선과 마지막 저장 답은 그 뒤만 보여 준다
  const [frozen, setFrozen] = useState({ text: 0, act: 0 });
  const frozenRef = useRef({ text: 0, act: 0 });
  const progressRef = useRef<AgentProgress | null>(null);
  const sendQueueRef = useRef<Promise<void>>(Promise.resolve());
  // 실행 중에 전달된 추가 입력 (같은 턴의 사용자 말로 공통 메모리 학습에 함께 쓴다)
  const extraUserRef = useRef<string[]>([]);
  /** 이번 실행에서 마지막으로 굳힌 답 메시지 (마지막에 남은 글이 없으면 통계·참고 사항을 여기에 붙인다) */
  const lastFrozenIdRef = useRef<string | null>(null);
  const [pending, setPending] = useState<PendingPermission[]>([]);
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  // 긴 대화는 최근 VISIBLE_RECENT개만 보이고 위에서 펼친다(저장 안 함 — 프로젝트를 바꾸거나 앱을 다시 켜면 접힘)
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const hiddenCount = Math.max(0, messages.length - VISIBLE_RECENT);
  const focusIndex = focusMessage ? messages.findIndex((m) => m.id === focusMessage) : -1;
  if (openedFor !== project.id && focusIndex >= 0 && focusIndex < hiddenCount) setOpenedFor(project.id);
  if (openedFor === project.id && hiddenCount === 0) setOpenedFor(null);
  const hiddenStart = openedFor === project.id ? 0 : hiddenCount;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(inputRef, input);
  // 실행 도중 "항상 허용"한 규칙을 같은 실행의 다음 요청에도 바로 적용하기 위해 최신 값을 참조
  const allowedRef = useRef<string[]>(project.allowedTools ?? []);
  useEffect(() => {
    allowedRef.current = project.allowedTools ?? [];
  }, [project.allowedTools]);
  // 화면이 닫힐 때(프로젝트 삭제 등) 실행을 멈추고 대기 중인 권한 요청을 거절한다 — 아무도 답할 수 없어 CLI가 영원히 기다리는 것을 막는다
  const runRef = useRef<AgentRun | null>(null);
  const pendingRef = useRef<PendingPermission[]>([]);
  useEffect(() => {
    runRef.current = run;
    pendingRef.current = pending;
  }, [run, pending]);
  // 조직도에 팀 상태를 올린다 (팀이 없고 총괄 상태도 그대로면 올리지 않아 스트림 중 불필요한 갱신을 피한다)
  const publishedRef = useRef<LiveTeam | null>(null);
  useEffect(() => {
    const members = progress?.team ?? lastTeam.members;
    const activity = (progress?.activity ?? lastTeam.activity).filter((a) => a.by);
    // 실행 중이 아니고 팀원 기록이 없으면(앱을 다시 켠 뒤) 마지막 총괄 답변에 저장된 팀 요약으로 박스를 복원한다
    let summary: LiveTeam["summary"];
    if (!run && !members.length) summary = [...messages].reverse().find((m) => m.role === "assistant")?.team;
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const auto = run ? progress?.auto : lastTeam.auto;
    const next: LiveTeam = { members, activity, running: !!run, leadWaiting: pending.some((p) => !p.request.byRole), leadModel: lastTeam.leadModel, auto, request: lastUser?.content, requestAt: lastUser?.createdAt, summary };
    const prev = publishedRef.current;
    if (prev && !members.length && !prev.members.length && prev.summary === next.summary &&prev.request === next.request && prev.requestAt === next.requestAt && prev.running === next.running && prev.leadWaiting === next.leadWaiting && prev.leadModel === next.leadModel && JSON.stringify(prev.auto) === JSON.stringify(next.auto)) return;
    publishedRef.current = next;
    publish(next);
  }, [progress, lastTeam, run, pending, publish, messages]);
  useEffect(
    () => () => {
      pendingRef.current.forEach((p) => p.resolve({ behavior: "deny", message: "화면이 닫혀 거부되었습니다." }));
      runRef.current?.cancel();
    },
    [],
  );
  // 자동 승인: 실행 도중 바꿔도 다음 요청부터 바로 적용되도록 최신 값을 참조
  const autoRef = useRef(project.permissionMode === "auto");
  const autoCountRef = useRef(0);
  useEffect(() => {
    autoRef.current = project.permissionMode === "auto";
  }, [project.permissionMode]);

  const agentName = getAgent(project.agent).name;
  const permissionMode = project.permissionMode ?? "default";
  const allowedTools = project.allowedTools ?? [];
  const leadModel = pickLeadModel(project.leadModel);
  const { roster, addRoles } = useTeamRoster(project.id);
  const isLocal = backend.kind === "local";
  // ── 대화 상대 (총괄 / 팀원 스레드) ──
  const liveNames = numberRoles(live.members);
  const targetNames = [...new Set([...Object.keys(teamData.threads), ...liveNames, ...roster.map((r) => r.name)])];
  const thread = target ? teamData.threads[target] : undefined;
  const targetLive: TeamMember | undefined = target ? live.members.findLast((_, i) => liveNames[i] === target) : undefined;
  const inputValueRef = useRef(input);
  const targetRef = useRef(target);
  const draftsRef = useRef<Record<string, string>>({});
  const prevTargetRef = useRef<string | null>(null);
  useEffect(() => {
    inputValueRef.current = input;
    targetRef.current = target;
  });
  useEffect(() => {
    // 역할이 지워져 대화 상대가 없어지면 총괄로 돌아간다
    if (target && !targetNames.includes(target)) setTarget(null);
  });
  useEffect(() => {
    // 대화 상대를 바꾸면 입력 중 글을 상대별로 보관하고 새 상대의 글을 불러온다
    const prev = prevTargetRef.current;
    if (prev === target) return;
    prevTargetRef.current = target;
    const current = inputValueRef.current;
    draftsRef.current[prev ?? ""] = current;
    if (prev) updateTeamChat((d) => setDraft(d, prev, current));
    setInput(draftsRef.current[target ?? ""] ?? (target ? getTeamChat(project.id).threads[target]?.draft : "") ?? "");
  }, [target, project.id, updateTeamChat]);
  useEffect(() => {
    // 열어 본 팀원 스레드의 새 답변은 읽은 것으로
    if (target && thread && thread.messages.some((m) => m.from === "member" && m.createdAt > thread.readAt)) {
      updateTeamChat((d) => markRead(d, target, new Date().toISOString()));
    }
  }, [target, thread, updateTeamChat]);

  const slashMatches = matchSlash(input);
  const status = agents.find(project.agent);
  // 실행할 수 없는 상태면 안내하고 입력을 막는다
  const isRemoteProject = !!project.location?.remote; // 원격(SSH) 프로젝트는 원격 PC의 Claude Code를 쓰므로 이 PC의 설치 여부를 보지 않는다
  const blockedReason = !isLocal
    ? "이 PC에서 실행할 수 없는 프로젝트입니다. (탐색기 아래 안내 참고)"
    : isRemoteProject
      ? null
      : agents.loading && !status
        ? "에이전트를 확인하는 중…"
        : status && !status.installed
        ? `${agentName}가 이 PC에 설치되어 있지 않습니다. 설치한 뒤 대시보드에서 다시 확인하세요.`
        : null;

  // 새 메시지·대화 상대 전환 때 맨 아래로. 팀 링크로 특정 메시지를 열었을 때는 그 메시지 위치를 유지한다(TeamThreadView가 옮김)
  const threadLength = thread?.messages.length ?? 0;
  useEffect(() => {
    if (focusMessage) return;
    const toBottom = () => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    };
    toBottom();
    // 숨겼다 다시 보인 칸은 추정 높이로 먼저 잡히므로, 실제 높이로 그려진 뒤 한 번 더 맞춘다
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(toBottom);
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [messages.length, progress, pending.length, target, threadLength, focusMessage]);

  /** 권한 모드 변경. 자동 승인으로 바꾸면 이미 떠 있는 권한 요청도 바로 허용한다 (질문·계획 승인은 제외). */
  function changePermissionMode(mode: PermissionMode) {
    autoRef.current = mode === "auto";
    onPermissionModeChange(mode);
    if (mode !== "auto") return;
    const waiting = pending.filter((p) => !needsUserAnswer(p.request.toolName));
    autoCountRef.current += waiting.length;
    setPending((prev) => prev.filter((p) => !waiting.includes(p)));
    waiting.forEach((p) => p.resolve({ behavior: "allow" }));
  }

  // 머리줄의 권한 버튼이 자동 승인으로 바꾸면 이미 기다리던 요청도 바로 허용한다 (changePermissionMode와 같은 처리)
  useEffect(() => {
    if (project.permissionMode !== "auto") return;
    const waiting = pendingRef.current.filter((p) => !needsUserAnswer(p.request.toolName));
    if (waiting.length === 0) return;
    autoCountRef.current += waiting.length;
    setPending((prev) => prev.filter((p) => !waiting.includes(p)));
    waiting.forEach((p) => p.resolve({ behavior: "allow" }));
  }, [project.permissionMode]);

  function decide(item: PendingPermission, decision: PermissionDecision) {
    if (decision.behavior === "allow" && decision.rememberRule && !allowedRef.current.includes(decision.rememberRule)) {
      allowedRef.current = [...allowedRef.current, decision.rememberRule];
      onAllowedToolsChange(allowedRef.current);
    }
    setPending((prev) => prev.filter((p) => p !== item));
    item.resolve(decision);
  }

  /** 이미지 파일을 첨부 목록에 추가 (선택·붙여넣기 공통). 형식이 아니거나 장수를 넘으면 안내 */
  async function attach(files: File[]) {
    const images = files.filter(isImageFile);
    if (!images.length) {
      if (files.length) setAttachError("PNG·JPEG·GIF·WebP 이미지만 첨부할 수 있습니다.");
      return;
    }
    const room = MAX_ATTACHMENTS - attachments.length;
    setAttachError(images.length > room ? `이미지는 한 번에 ${MAX_ATTACHMENTS}장까지 첨부할 수 있습니다.` : null);
    try {
      const prepared = await Promise.all(images.slice(0, Math.max(0, room)).map(prepareImage));
      setAttachments((prev) => [...prev, ...prepared].slice(0, MAX_ATTACHMENTS));
    } catch (error) {
      setAttachError(errorMessage(error));
    }
  }

  /** 에이전트를 부르지 않는 슬래시 명령 (/help · /model · 잘못된 명령). 입력과 답을 대화에 남긴다 */
  function runLocalCommand(action: Exclude<SlashAction, { type: "none" }>, typed: string) {
    const modelIds = LEAD_MODEL_CHOICES.map((c) => c.id).join(" · ");
    let reply: string;
    if (action.type === "help") {
      reply = helpText();
    } else if (action.type === "model") {
      const choice = LEAD_MODEL_CHOICES.find((c) => c.id === action.arg);
      if (choice) {
        onLeadModelChange({ leadModel: choice.id });
        reply = `총괄 모델을 **${choice.label}**로 바꿨습니다. 다음 요청부터 적용됩니다.`;
      } else if (action.arg) {
        reply = `'${action.arg}'은(는) 없는 모델입니다. ${modelIds} 중에서 고르세요.`;
      } else {
        const current = LEAD_MODEL_CHOICES.find((c) => c.id === leadModel)?.label ?? leadModel;
        reply = `총괄 모델: **${current}**. 바꾸려면 "/model sonnet"처럼 입력하세요 — ${modelIds}`;
      }
    } else if (action.type === "plan") {
      reply = "기획할 내용을 함께 적어 주세요. 예: /plan 로그인 기능 추가";
    } else {
      reply = `지원하지 않는 명령입니다: /${action.name}. /help로 사용할 수 있는 명령을 볼 수 있습니다.`;
    }
    setInput("");
    addMessage({ role: "user", content: typed, agent: project.agent });
    addMessage({ role: "assistant", content: reply, agent: project.agent });
  }

  /** 에이전트 실행을 시작한다 (권한 요청은 같은 규칙으로 처리). 동기 오류는 호출한 쪽이 잡는다 */
  function startRun(prompt: string, model: RunModel, images?: { mediaType: string; data: string }[], seeds?: TeamSeed[], carry?: { known?: Record<string, TeamKnown>; freshPrompt?: string }): AgentRun {
    return backend.runAgent(
        {
          agent: project.agent,
          project,
          prompt,
          sessionId: sessions[project.agent],
          permissionMode,
          allowedTools,
          leadModel: model,
          images,
          teamSeeds: seeds,
          teamKnown: carry?.known,
          freshPrompt: carry?.freshPrompt,
          enabledSkills: enabledSkillsOf(project.id),
          enabledMcp: enabledMcpOf(project.id),
          imageGen: imageGenOf(project.id),
        },
        {
          onProgress: (p) => {
            progressRef.current = p;
            setProgress(p);
          },
          onPermission: (request) =>
            new Promise<PermissionDecision>((resolve) => {
              // 같은 실행 중에 "항상 허용"한 규칙과 일치하면 다시 묻지 않는다
              if (request.suggestedRule && allowedRef.current.includes(request.suggestedRule)) {
                resolve({ behavior: "allow" });
                return;
              }
              // 자동 승인: 사용자가 답해야 하는 질문·계획 승인만 묻는다
              if (autoRef.current && !needsUserAnswer(request.toolName)) {
                autoCountRef.current++;
                resolve({ behavior: "allow" });
                return;
              }
              setPending((prev) => [...prev, { request, resolve }]);
            }),
        },
      );
  }

  /** 팀원 대화에서 보낸 말을 전달 턴(싼 모델)으로 그 팀원에게 전달한다. 팀원의 답은 그 팀원의 스레드에만 남는다 */
  async function submitToMember(typed: string) {
    const role = target;
    if (!role || !typed || run || blockedReason) return;
    const before = getTeamChat(project.id).threads[role];
    const resumedFrom = sessions[project.agent];
    const wake = canWake(before, resumedFrom);
    setInput("");
    delete draftsRef.current[role];
    saveTeamChat(project.id, addUserMessage(getTeamChat(project.id), role, newId(), typed, new Date().toISOString()));
    const guide = roster.find((r) => r.name === role || r.name === role.replace(/ \d+$/, ""))?.guide;
    const seeds: TeamSeed[] = wake && before?.toolUseId && before.agentId ? [{ id: before.toolUseId, role, title: "", agentId: before.agentId }] : [];
    const prompt = buildRelayPrompt({ role, agentId: wake ? before?.agentId : undefined, guide, context: wake ? "" : recentContext(before), message: typed });
    const fail = (content: string) =>
      saveTeamChat(project.id, addRelayReply(getTeamChat(project.id), role, { id: newId(), content, createdAt: new Date().toISOString(), status: "error" }));
    let current: AgentRun;
    try {
      current = startRun(prompt, "haiku", undefined, seeds);
    } catch (error) {
      fail(errorMessage(error));
      return;
    }
    setRun(current);
    setLastTeam({ members: [], activity: [] });
    setProgress({ text: "", activity: [], team: [] });
    autoCountRef.current = 0;
    try {
      const result = await current.result;
      // Claude Code의 비용은 이어진 세션 전체의 누적값이라 직전 누적값을 빼서 이번 실행 하나의 비용으로 바꾼다
      if (result.stats) result.stats = { ...result.stats, costUsd: takeRunCost(project.id, result.stats.costUsd, result.sessionId, resumedFrom) };
      if (result.sessionId) setSession(project.agent, result.sessionId);
      rememberModel(result.stats?.model);
      const outcome = parseRelayResult(result.text, wake);
      const workers = result.team.filter((m) => m.state !== "idle");
      const woken = workers.find((m) => !!before?.agentId && m.agentId === before.agentId);
      const member = outcome.kind === "relayed" ? woken : outcome.kind === "respawned" ? workers.find((m) => m !== woken) : undefined;
      setLastTeam({ members: workers, activity: result.activity.filter((a) => a.by), leadModel: result.stats?.model });
      if (result.cancelled) {
        fail("전달을 중지했습니다.");
      } else if (member && member.state === "done" && member.report) {
        saveTeamChat(
          project.id,
          addRelayReply(
            getTeamChat(project.id),
            role,
            { id: newId(), content: member.report, createdAt: new Date().toISOString(), model: member.model, files: member.files.length ? member.files : undefined, status: "done", via: outcome.kind === "respawned" ? "respawn" : "relay", durationMs: result.stats?.durationMs, costUsd: result.stats?.costUsd, sessionPct: result.stats?.sessionPct },
            { agentId: member.agentId, toolUseId: member.of ?? member.id, leadSessionId: result.sessionId, lastModel: member.model },
          ),
        );
      } else {
        const why = member?.report || (outcome.kind === "respawned" ? outcome.reason : "") || (result.isError ? result.text : "");
        fail(`팀원에게 전달하지 못했습니다.${why ? ` (${why.split("\n")[0].slice(0, 200)})` : ""}`);
      }
      playChatDoneSound(result.cancelled ? "cancelled" : result.isError ? "error" : "done", "project");
    } catch (error) {
      fail(errorMessage(error));
      playChatDoneSound("error", "project");
    } finally {
      setRun(null);
      setProgress(null);
      setPending([]);
    }
  }

  /** 실행 중인 총괄에게 메시지를 더 보낸다. 답은 같은 실행의 마지막 답변에 합쳐진다. 입력이 이미 닫혔으면 이번 실행이 끝난 뒤 새 실행으로 보낸다 */
  async function sendWhileRunning(typed: string, current: AgentRun) {
    const slash = parseSlash(typed);
    if (slash.type !== "none" && !(slash.type === "plan" && slash.arg)) {
      runLocalCommand(slash, typed);
      return;
    }
    const text = slash.type === "plan" ? planPrompt(slash.arg) : typed;
    setInput("");
    // Enter를 누른 순간: 지금까지의 답을 저장 메시지로 굳히고 그 아래에 사용자 메시지를 바로 보여 준다 (대화가 시간 순서로 읽히게)
    const snap = progressRef.current;
    if (snap) {
      const done = frozenRef.current;
      const cut = snap.text.length;
      const part = snap.text.slice(done.text, cut).trim();
      const own = snap.activity.filter((x) => !x.by);
      const acts = own.slice(done.act);
      if (part || acts.length) lastFrozenIdRef.current = addMessage({ role: "assistant", content: part, agent: project.agent, activity: acts.length ? acts : undefined });
      frozenRef.current = { text: cut, act: own.length };
      setFrozen(frozenRef.current);
    }
    addMessage({ role: "user", content: typed, agent: project.agent });
    // 보내기는 순서대로 하나씩 (뒤에 보낸 말이 앞선 말을 앞지르지 못하게). 앞선 말이 "끝난 뒤 새 실행"으로 밀리면 뒤따르는 말도 그 뒤에서 차례로 간다
    const turn = sendQueueRef.current.then(async () => {
      let delivered = false;
      try {
        delivered = await current.send(text);
      } catch (error) {
        setAttachError(errorMessage(error));
        return;
      }
      if (delivered) {
        extraUserRef.current.push(typed);
        return;
      }
      await current.result.catch(() => undefined);
      for (let i = 0; i < 50 && runRef.current; i++) await new Promise((r) => setTimeout(r, 100));
      await submitRef.current(typed, true); // 이미 화면에 있으니 사용자 메시지는 다시 넣지 않는다 (이 새 실행이 끝나야 다음 말이 이어진다)
    });
    sendQueueRef.current = turn.catch(() => undefined);
  }

  /** handOver: 팀원 스레드의 "총괄에게 맡기기" — 같은 말을 총괄에게 그대로 보낸다 */
  async function submit(handOver?: string, shown = false) {
    const typed = (handOver ?? input).trim();
    // 총괄이 실행 중이면(특히 팀원을 기다리며 쉬는 동안) 새 실행 대신 실행 중인 프로세스에 보낸다
    if (run && !target && handOver === undefined && typed && !blockedReason) {
      if (attachments.length) setAttachError("실행 중에는 이미지를 함께 보낼 수 없습니다.");
      else void sendWhileRunning(typed, run);
      return;
    }
    if ((!typed && !attachments.length && handOver === undefined) || run || blockedReason) return;
    if (target && handOver === undefined) {
      void submitToMember(typed);
      return;
    }
    // 슬래시 명령: 앱이 직접 처리한다 (/plan은 요청 문장을 만들어 에이전트에 보낸다)
    const slash = parseSlash(typed);
    if (slash.type !== "none" && !(slash.type === "plan" && slash.arg)) {
      runLocalCommand(slash, typed);
      return;
    }
    const text = slash.type === "plan" ? planPrompt(slash.arg) : typed || "첨부한 이미지를 확인해 줘.";
    const sent = handOver === undefined ? attachments : [];
    if (handOver === undefined) {
      setInput("");
      setAttachments([]);
      setAttachError(null);
    }
    if (!shown) addMessage({ role: "user", content: typed, agent: project.agent, images: sent.length ? sent.map((a) => a.preview) : undefined });

    // 사용자가 평가하는 대상은 이번 입력 직전의 어시스턴트 답변이다 (공통 메모리 턴 학습의 문맥)
    const previousAnswer = [...messages].reverse().find((m) => m.role === "assistant" && !m.error && m.content.trim())?.content ?? "";
    extraUserRef.current = [];
    const resumedFrom = sessions[project.agent];
    const threads = getTeamChat(project.id).threads;
    const roster = getTeamRoster(project.id);
    const wakeIds: Record<string, string> = {};
    for (const r of roster) {
      const t = threads[r.name];
      if (t?.agentId && canWake(t, resumedFrom)) wakeIds[r.name] = t.agentId;
    }
    // 앞선 실행에서 만든 팀원: 총괄이 SendMessage로 다시 부르면 박스를 만들고 같은 이름의 스레드에 기록한다
    const known: Record<string, TeamKnown> = {};
    for (const [name, t] of Object.entries(threads)) {
      if (t.agentId && canWake(t, resumedFrom)) known[t.agentId] = { name, model: t.lastModel, toolUseId: t.toolUseId };
    }
    // 명단은 세션 첫 턴·명단이 바뀐 턴·자동 요약 뒤 첫 턴에만 붙인다 (그 밖에는 이어 가는 세션이 이미 알고 있다)
    const boundary = [...messages].reverse().find((m) => m.compactBoundary)?.id ?? "";
    const rosterNote = rosterForTurn(project.id, roster, wakeIds, resumedFrom, boundary);
    let current: AgentRun;
    try {
      current = startRun(
        prependRoster(rosterNote, text),
        leadModel,
        sent.length ? sent.map(({ mediaType, data }) => ({ mediaType, data })) : undefined,
        undefined,
        { known, freshPrompt: prependRoster(rosterPrompt(roster), text) },
      );
    } catch (error) {
      addMessage({ role: "assistant", content: errorMessage(error), agent: project.agent, error: true });
      return;
    }
    setRun(current);
    setLastTeam({ members: [], activity: [] });
    setProgress({ text: "", activity: [], team: [] });
    progressRef.current = null;
    frozenRef.current = { text: 0, act: 0 };
    setFrozen(frozenRef.current);
    autoCountRef.current = 0;
    try {
      const result = await current.result;
      // Claude Code의 비용은 이어진 세션 전체의 누적값이라 직전 누적값을 빼서 이번 실행 하나의 비용으로 바꾼다
      if (result.stats) result.stats = { ...result.stats, costUsd: takeRunCost(project.id, result.stats.costUsd, result.sessionId, resumedFrom) };
      setLastTeam({ members: result.team, activity: result.activity.filter((a) => a.by), leadModel: result.stats?.model, auto: result.auto });
      if (result.sessionId) setSession(project.agent, result.sessionId);
      // 실행 중 보낸 메시지 앞에서 이미 저장한 앞부분은 빼고 나머지만 이 답에 남긴다.
      // 공통 메모리는 답이 끝날 때마다 Haiku가 따로 학습한다 (memory-turn.ts). 채팅 에이전트는 읽기만 한다
      const head = frozenRef.current.text;
      const rest = head > 0 && result.text.length >= head ? result.text.slice(head) : result.text;
      const visibleText = rest.trim();
      const notes = [...result.notes];
      if (autoCountRef.current > 0) notes.push(`권한 요청 ${autoCountRef.current}건을 자동 승인했습니다.`);
      rememberModel(result.stats?.model);
      // 팀원이 일했으면 팀원별 스레드에 기록하고 총괄 답변에는 요약과 한 줄 링크만 남긴다 (팀원의 도구 기록은 저장하지 않는다)
      let team: ChatMessage["team"];
      let teamLinks: ChatMessage["teamLinks"];
      const worked = result.team.filter((m) => m.state !== "idle");
      if (worked.length) {
        const out = recordTeamRun(getTeamChat(project.id), worked, { now: new Date().toISOString(), leadSessionId: result.sessionId, newId });
        saveTeamChat(project.id, out.data);
        // 실제로 부른 팀원 중 명단에 없는 것을 명단에 넣어 다시 켠 뒤에도 팀원 열에 남게 한다 (× 삭제는 명단·스레드 둘 다 지운다)
        const extra = rolesFromRun(getTeamRoster(project.id), worked);
        if (extra.length) addRoles(extra);
        team = out.summaries;
        teamLinks = out.links;
      }
      const ownActivity = result.activity.filter((a) => !a.by).slice(frozenRef.current.act);
      const split = frozenRef.current.text > 0 || frozenRef.current.act > 0;
      if (targetRef.current !== null) bumpLeadUnread();
      const frozenId = lastFrozenIdRef.current;
      if (split && frozenId && !visibleText && !ownActivity.length && !team && !teamLinks && !result.isError && !result.compacted) {
        // 남은 글이 없으면 빈 말풍선을 만들지 않고, 통계·참고 사항을 이번 실행에서 마지막으로 굳힌 답에 붙인다
        patchMessage(frozenId, { stats: result.stats, notes: notes.length ? notes : undefined });
      } else {
        addMessage({
          role: "assistant",
          content: visibleText || (result.cancelled || split ? "" : "(응답 없음)"),
          agent: project.agent,
          activity: ownActivity.length ? ownActivity : undefined,
          notes: notes.length ? notes : undefined,
          error: result.isError,
          stats: result.stats,
          team,
          teamLinks,
          ...(result.compacted ? { compactBoundary: true } : {}),
        });
      }
      // 오류 없이 끝난 턴: 사용자의 평가 피드백을 공통 메모리에 배경으로 학습한다 (로컬·SSH 원격 공통, 기다리지 않는다)
      if (!result.isError) learnFromTurn([typed, ...extraUserRef.current].join("\n\n"), previousAnswer);
      playChatDoneSound(result.cancelled ? "cancelled" : result.isError ? "error" : "done", "project");
    } catch (error) {
      addMessage({ role: "assistant", content: errorMessage(error), agent: project.agent, error: true });
      playChatDoneSound("error", "project");
    } finally {
      setRun(null);
      setProgress(null);
      progressRef.current = null;
      frozenRef.current = { text: 0, act: 0 };
      lastFrozenIdRef.current = null;
      extraUserRef.current = [];
      setFrozen(frozenRef.current);
      setPending([]);
    }
  }

  // 실행이 끝난 뒤 최신 submit으로 다시 보내기 위해 (끝나기를 기다린 동안 낡은 클로저를 쓰지 않게)
  const submitRef = useRef(submit);
  useEffect(() => {
    submitRef.current = submit;
  });

  // 다른 화면(지침 칸 "AI에게 맡기기")이 맡긴 글을 총괄에게 사용자 메시지로 보낸다. 실행 중이면 "작업 중 추가 입력"으로 붙는다
  const { chatRequest, clearChatRequest } = useTeam();
  const deliverRef = useRef((text: string) => {
    void text;
  });
  useEffect(() => {
    deliverRef.current = (text: string) => {
      setTarget(null);
      if (blockedReason) setInput(text);
      else if (runRef.current) void sendWhileRunning(text, runRef.current);
      else void submitRef.current(text);
    };
  });
  useEffect(() => {
    if (!chatRequest) return;
    clearChatRequest();
    deliverRef.current(chatRequest);
  }, [chatRequest, clearChatRequest]);

  return (
    <div ref={bind} className="flex h-full min-h-0 flex-col">
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="chat-scroll">
        <div className="space-y-3" style={{ zoom: zoom / 100 }} data-testid="chat-zoomed" data-zoom-content>
        {target && (
          <TeamThreadView
            role={target}
            thread={thread}
            live={targetLive}
            focusMessage={focusMessage}
            onOpenFile={onOpenFile}
            onHandOver={(text) => {
              setTarget(null);
              void submit(text);
            }}
          />
        )}
          <div className={target ? "hidden" : "space-y-3"} data-testid="lead-thread">
          {messages.length === 0 && !run && (
            <p className="pt-8 text-center text-sm text-muted">
              {agentName}에게 요청해 보세요.
              <br />
              {`프로젝트 폴더에서 실행됩니다. 권한: ${PERMISSION_LABELS[permissionMode]} — ${PERMISSION_HINTS[permissionMode]}`}
            </p>
          )}
          {hiddenStart > 0 && <ShowOlderButton count={hiddenStart} onExpand={() => setOpenedFor(project.id)} testId="chat-show-older" />}
          {(hiddenStart > 0 ? messages.slice(hiddenStart) : messages).map((m) => (
            <Fragment key={m.id}>
              {m.trimmedBefore && <p className="text-center text-[11px] text-muted" data-testid="trimmed-note">이전 대화는 요약되었습니다</p>}
              <MessageBubble
                message={m}
                onOpenThread={openThread}
              />
            </Fragment>
          ))}
          {run && progress && (
            <div className="flex justify-start">
              <div className="w-full max-w-[92%] rounded-2xl border border-border bg-background px-3.5 py-2 text-sm">
                <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted">
                  <Loader2 className="size-3 animate-spin" aria-hidden />
                  {pending.length ? `${agentName}가 응답을 기다립니다` : `${agentName} 작업 중…`}
                </div>
                {progress.text.length > frozen.text && <Markdown text={progress.text.slice(frozen.text).trim()} />}
              </div>
            </div>
          )}
          </div>
        {pending.some((p) => !needsUserAnswer(p.request.toolName)) && (
          <div className="flex justify-end">
            <button
              onClick={() => changePermissionMode("auto")}
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted hover:bg-background hover:text-foreground"
              title={PERMISSION_HINTS.auto}
            >
              <ShieldCheck className="size-3.5" aria-hidden />
              이후 모두 자동 승인
            </button>
          </div>
        )}
        {pending.map((item) => (
          <div key={item.request.requestId}>
            {item.request.byRole && (
              <p className="mb-1 text-xs font-medium text-orange-600" data-testid="permission-by">
                {item.request.byRole} 담당의 요청
              </p>
            )}
            <PermissionPrompt agentName={agentName} request={item.request} onDecide={(d) => decide(item, d)} />
          </div>
        ))}
        </div>
      </div>

      {blockedReason && (
        <p className="flex gap-1.5 border-t border-border px-4 py-2 text-xs text-muted">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {blockedReason}
        </p>
      )}

      {(attachments.length > 0 || attachError) && (
        <div className="border-t border-border px-3 pt-2">
          {attachments.length > 0 && (
            <ul className="flex flex-wrap gap-2" aria-label="첨부한 이미지" data-testid="attachments">
              {attachments.map((a, i) => (
                <li key={i} className="relative">
                  {/* eslint-disable-next-line @next/next/no-img-element -- 정적 export에서는 data URL 미리보기를 그대로 쓴다 */}
                  <img src={a.preview} alt={a.name} title={a.name} className="size-14 rounded-md border border-border object-cover" />
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== i))}
                    aria-label={`${a.name} 첨부 해제`}
                    className="absolute -right-1.5 -top-1.5 rounded-full border border-border bg-surface p-0.5 text-muted hover:text-red-600"
                  >
                    <X className="size-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {attachError && <p className="mt-1 text-xs text-red-600">{attachError}</p>}
        </div>
      )}

      {slashMatches.length > 0 && (
        <ul className="border-t border-border px-3 pt-2 text-xs" aria-label="슬래시 명령" data-testid="slash-list">
          {slashMatches.map((c) => (
            <li key={c.name}>
              <button
                type="button"
                onClick={() => {
                  setInput(`/${c.name} `);
                  inputRef.current?.focus();
                }}
                className="flex w-full items-baseline gap-2 rounded px-1.5 py-1 text-left hover:bg-background"
              >
                <span className="font-mono text-accent">{c.usage}</span>
                <span className="text-muted">{c.hint}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {target && run && (
        <p className="border-t border-border px-4 pt-2 text-xs text-muted" data-testid="team-busy">
          팀이 작업 중입니다 — 끝나면 보낼 수 있습니다
        </p>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className={`flex items-end gap-2 p-3 ${attachments.length > 0 || attachError || slashMatches.length > 0 ? "" : "border-t border-border"}`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          hidden
          data-testid="attach-input"
          onChange={(e) => {
            void attach(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={!!blockedReason || !!run || !!target || attachments.length >= MAX_ATTACHMENTS}
          aria-label="이미지 첨부"
          title="이미지 첨부 (붙여넣기도 가능)"
          className="rounded-lg border border-border p-2.5 text-muted hover:bg-background hover:text-foreground disabled:opacity-40"
        >
          <ImagePlus className="size-4" />
        </button>
        <textarea
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onPaste={(e) => {
            // 클립보드에 이미지가 있으면(스크린샷 등) 첨부로 처리하고 글 붙여넣기는 막는다
            const files = Array.from(e.clipboardData.files).filter(isImageFile);
            if (!files.length) return;
            e.preventDefault();
            void attach(files);
          }}
          onKeyDown={(e) => {
            // 슬래시 명령 이름을 치는 중 Tab: 첫 후보로 완성
            if (e.key === "Tab" && slashMatches.length > 0) {
              e.preventDefault();
              setInput(`/${slashMatches[0].name} `);
              return;
            }
            // 한글 IME 조합 중 Enter는 무시 (중복 전송 방지)
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          rows={1}
          disabled={!!blockedReason}
          placeholder={target ? `${target}에게 말하기 (Enter 전송, Shift+Enter 줄바꿈)` : "메시지 입력 (Enter 전송, Shift+Enter 줄바꿈)"}
          aria-label="메시지 입력"
          data-testid="chat-input"
          className="min-h-10 flex-1 resize-none overflow-y-hidden rounded-lg border border-border bg-background px-3 py-2 text-sm leading-5 outline-none focus:border-accent disabled:opacity-50"
        />
        {run && !input.trim() ? (
          <button
            type="button"
            onClick={() => run.cancel()}
            aria-label="실행 중지"
            data-testid="chat-stop"
            title="실행 중지"
            className="rounded-lg border border-border p-2.5 text-red-600 hover:bg-background"
          >
            <Square className="size-4" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={(!input.trim() && !attachments.length) || !!blockedReason}
            aria-label="전송"
            data-testid="chat-send"
            className="rounded-lg border border-transparent bg-accent p-2.5 text-white disabled:opacity-40 dark:text-zinc-950"
          >
            <SendHorizontal className="size-4" />
          </button>
        )}
      </form>
    </div>
  );
}

/** 입력창이 화면에서 차지할 수 있는 최대 비율. 넘으면 내부 스크롤 */
const INPUT_MAX_VIEWPORT = 0.5;

/**
 * 입력 내용에 맞춰 입력창 높이를 늘리고 줄인다.
 * 창 크기·패널 너비가 바뀌면(줄바꿈 위치가 달라짐) 다시 계산한다.
 */
function useAutoGrow(ref: React.RefObject<HTMLTextAreaElement | null>, value: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      const max = Math.max(120, Math.round(window.innerHeight * INPUT_MAX_VIEWPORT));
      el.style.height = "auto";
      // scrollHeight는 테두리를 뺀 값 (box-sizing: border-box)
      const border = el.offsetHeight - el.clientHeight;
      const needed = el.scrollHeight + border;
      el.style.height = `${Math.min(needed, max)}px`;
      el.style.overflowY = needed > max ? "auto" : "hidden";
    };
    fit();
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === lastWidth) return;
      lastWidth = el.clientWidth;
      fit();
    });
    observer.observe(el);
    window.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [ref, value]);
}

/**
 * 대화 한 칸. memo로 감싸 입력창에 글자를 칠 때마다 지난 답변(마크다운 파싱)을 전부 다시 그리지 않게 한다 —
 * 대화가 길수록 입력이 굼떠지던 원인이었다.
 */
interface BubbleProps {
  message: ChatMessage;
  onOpenThread: (role: string, messageId?: string) => void;
}

const MessageBubble = memo(function MessageBubble({ message: m, onOpenThread }: BubbleProps) {
  const isUser = m.role === "user";
  const { content } = m;
  const parsed = useMemo(() => ({ text: content && !isUser ? content.trim() : "" }), [content, isUser]);
  // 이번 응답에서 작업현황.md를 고쳤으면 표시한다
  const docs = isUser ? [] : docUpdates(m.activity);
  const statsText = isUser ? "" : formatRunStats(m.stats);
  const statsTitle = [
    m.stats?.model,
    "걸린 시간",
    m.stats?.costUsd !== undefined ? `약 ${formatCost(m.stats.costUsd)} (API 요금 기준 추정, 구독이면 실제 청구액이 아닙니다)` : "",
    m.stats?.sessionPct !== undefined ? sessionPctTip(m.stats.costUsd) : "",
  ].filter(Boolean).join(" · ");
  return (
    // content-visibility:auto — 화면 밖 메시지는 배치·그리기를 건너뛴다 (긴 대화에서 창 크기 변경이 느려지지 않게). 한 번 그린 높이는 기억한다
    <div className={`flex [contain-intrinsic-size:auto_120px] [content-visibility:auto] ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`rounded-2xl px-3.5 py-2 text-sm ${
          isUser
            ? "max-w-[85%] bg-accent whitespace-pre-wrap text-white dark:text-zinc-950"
            : m.error
              ? "w-full max-w-[92%] border border-red-300 bg-red-50 dark:border-red-800 dark:bg-red-950"
              : "w-full max-w-[92%] border border-border bg-background"
        }`}
      >
        {!isUser && <div className="mb-1 text-xs font-medium text-muted">{getAgent(m.agent).name}</div>}
        {m.images && m.images.length > 0 && (
          <div className={`flex flex-wrap justify-end gap-1.5 ${m.content ? "mb-1.5" : ""}`} data-testid="message-images">
            {m.images.map((src, i) => (
              // eslint-disable-next-line @next/next/no-img-element -- data URL 미리보기
              <img key={i} src={src} alt={`첨부 이미지 ${i + 1}`} className="max-h-24 rounded-md" />
            ))}
          </div>
        )}
        {m.content && (isUser ? m.content : <Markdown text={parsed.text} />)}
        {docs.length > 0 && (
          <p className="mt-2 inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] text-accent" data-testid="doc-updates">
            <FileText className="size-3" aria-hidden />
            문서 갱신: {docs.join(" · ")}
          </p>
        )}
        {m.notes?.map((note, i) => (
          <p key={i} className="mt-1.5 text-xs text-muted">
            ※ {note}
          </p>
        ))}
        <TeamSummaryLines team={m.team} links={m.teamLinks} onOpen={onOpenThread} />
        {statsText && (
          <p className="mt-1.5 text-[11px] text-muted" data-testid="run-stats" title={statsTitle}>
            {statsText}
          </p>
        )}
      </div>
    </div>
  );
});
