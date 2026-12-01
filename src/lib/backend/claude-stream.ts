// Claude Code 양방향 stream-json 출력 해석.
// 줄마다 JSON 이벤트:
//   system(init: session_id / permission_denied) · assistant(text, tool_use) · user(tool_result)
//   control_request(can_use_tool: 권한·질문 요청) · result

import { shortenRule } from "../allow-rules.ts";
import type { AgentExit } from "../desktop";
import type { ActivityItem, RunStats } from "../types";
import { createTeamTracker, type TeamKnown, type TeamMember, type TeamSeed } from "../team-status.ts";
import type { AutoActivity } from "../team-plan.ts";

const LEAD_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** 조사로 치지 않는 총괄 도구 (팀원 소통·질문·할 일 정리 등) */
const LEAD_NEUTRAL_TOOLS = new Set(["SendMessage", "TaskOutput", "TaskStop", "TodoWrite", "AskUserQuestion", "ExitPlanMode", "ToolSearch"]);
import { parseRateLimitEvent, type RateLimits } from "../usage-math.ts";
import type { AgentProgress, AgentRunResult, AskQuestion, PermissionDecision, PermissionRequest } from "./types";

type Input = Record<string, unknown>;

const MAX_OUTPUT = 8000;
const MAX_DETAIL_LINES = 60;

function relative(path: unknown, root: string): string {
  if (typeof path !== "string") return "";
  const normalizedRoot = root.replace(/[\\/]+$/, "").toLowerCase();
  return path.toLowerCase().startsWith(normalizedRoot) ? path.slice(normalizedRoot.length).replace(/^[\\/]/, "") : path;
}

function clip(text: string, maxLines = MAX_DETAIL_LINES): string {
  const lines = text.split("\n");
  return lines.length > maxLines ? [...lines.slice(0, maxLines), `… (${lines.length - maxLines}줄 더)`].join("\n") : text;
}

function diff(oldText: unknown, newText: unknown): string {
  const minus = String(oldText ?? "").split("\n").map((l) => `- ${l}`);
  const plus = String(newText ?? "").split("\n").map((l) => `+ ${l}`);
  return clip([...minus, ...plus].join("\n"));
}

/** 도구 호출을 사람이 읽을 요약(label)과 상세(detail: 명령·diff·내용)로 바꾼다 */
export function describeTool(name: string, input: Input, root: string): { label: string; detail?: string } {
  const file = relative(input.file_path ?? input.notebook_path ?? input.path, root);
  switch (name) {
    case "Read":
      return { label: `파일 읽기: ${file}` };
    case "Edit":
      return { label: `파일 수정: ${file}`, detail: diff(input.old_string, input.new_string) };
    case "MultiEdit": {
      const edits = Array.isArray(input.edits) ? (input.edits as Input[]) : [];
      return { label: `파일 수정: ${file}`, detail: clip(edits.map((e) => diff(e.old_string, e.new_string)).join("\n\n")) };
    }
    case "NotebookEdit":
      return { label: `노트북 수정: ${file}`, detail: clip(String(input.new_source ?? "")) };
    case "Write":
      return { label: `파일 작성: ${file}`, detail: clip(String(input.content ?? "")) };
    case "Bash":
    case "PowerShell":
      return { label: `명령 실행: ${String(input.description ?? input.command ?? "").slice(0, 80)}`, detail: String(input.command ?? "") };
    case "Glob":
    case "Grep":
      return { label: `검색: ${String(input.pattern ?? "")}` };
    case "WebFetch":
      return { label: `웹 가져오기: ${String(input.url ?? "")}` };
    case "WebSearch":
      return { label: `웹 검색: ${String(input.query ?? "")}` };
    case "ExitPlanMode":
      return { label: "계획 승인 요청", detail: String(input.plan ?? "") };
    case "AskUserQuestion":
      return { label: "질문" };
    case "TodoWrite":
      return { label: "할 일 목록 갱신" };
    case "Agent":
    case "Task":
      return { label: `팀원 호출: ${String(input.description ?? "")}`, detail: clip(String(input.prompt ?? ""), 30) };
    case "SendMessage":
      return { label: "팀원에게 전달", detail: clip(String(input.message ?? ""), 30) };
    default:
      return { label: name, detail: Object.keys(input).length ? clip(JSON.stringify(input, null, 2), 30) : undefined };
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "")).join("\n");
  }
  return "";
}

function rawSuggestedRule(request: Input, toolName: string, input: Input): string | undefined {
  const suggestions = Array.isArray(request.permission_suggestions) ? (request.permission_suggestions as Input[]) : [];
  for (const s of suggestions) {
    if (s.type !== "addRules" || s.behavior !== "allow" || !Array.isArray(s.rules)) continue;
    const rule = (s.rules as Input[])[0];
    if (rule && typeof rule.toolName === "string") {
      return typeof rule.ruleContent === "string" && rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName;
    }
  }
  if (toolName === "Bash" && typeof input.command === "string") return `Bash(${input.command})`;
  if (toolName === "AskUserQuestion" || toolName === "ExitPlanMode") return undefined;
  return toolName;
}

/** "항상 허용"으로 저장할 규칙 — 긴 명령은 줄이고, 줄일 수 없으면(여러 명령을 이은 스크립트 등) 제안하지 않는다 */
function suggestedRule(request: Input, toolName: string, input: Input): string | undefined {
  const rule = rawSuggestedRule(request, toolName, input);
  return rule === undefined ? undefined : shortenRule(rule);
}

function parseQuestions(input: Input): AskQuestion[] | undefined {
  if (!Array.isArray(input.questions)) return undefined;
  return (input.questions as Input[]).map((q) => ({
    question: String(q.question ?? ""),
    header: typeof q.header === "string" ? q.header : undefined,
    multiSelect: q.multiSelect === true,
    options: Array.isArray(q.options)
      ? (q.options as Input[]).map((o) => ({ label: String(o.label ?? ""), description: typeof o.description === "string" ? o.description : undefined }))
      : [],
  }));
}

/** 권한 결정 → CLI에 보낼 control_response */
export function buildControlResponse(request: PermissionRequest, decision: PermissionDecision) {
  const response =
    decision.behavior === "allow"
      ? { behavior: "allow", updatedInput: decision.updatedInput ?? request.input }
      : { behavior: "deny", message: decision.message };
  return { type: "control_response", response: { subtype: "success", request_id: request.requestId, response } };
}

export function createClaudeStreamParser(root: string, permissionLabel: string, teamSeeds: TeamSeed[] = [], carry: { known?: Record<string, TeamKnown> } = {}) {
  const texts: string[] = [];
  const activity: ActivityItem[] = [];
  let sessionId: string | undefined;
  let resultText: string | undefined;
  let isError = false;
  let denials = 0;
  let compacted = false;
  let stats: RunStats | undefined;
  let firstFive: RateLimits["fiveHour"];
  let lastFive: RateLimits["fiveHour"];
  /** 실행 동안 5시간 사용률 증가분(%p). 초기화 시각이 다르거나 값이 없으면 undefined */
  const sessionPct = (): number | undefined => {
    if (!firstFive || !lastFive || firstFive.resetsAt !== lastFive.resetsAt) return undefined;
    return Math.max(0, Math.round((lastFive.utilization - firstFive.utilization) * 1000) / 10);
  };
  const team = createTeamTracker(teamSeeds, root, carry.known);
  // 작업 흐름 박스를 만들 총괄 활동 기록
  const lead = { researched: false, agents: false, leadEdited: false, latest: "other" as AutoActivity["latest"] };
  const trackLead = (name: string) => {
    if (name === "Agent" || name === "Task") {
      lead.agents = true;
      lead.latest = "agent";
    } else if (LEAD_EDIT_TOOLS.has(name)) {
      lead.leadEdited = true;
      lead.latest = "edit";
    } else if (!LEAD_NEUTRAL_TOOLS.has(name)) {
      if (!lead.agents && !lead.leadEdited) lead.researched = true;
      lead.latest = "research";
    }
  };
  const autoOf = (members: TeamMember[], failed: boolean): AutoActivity => ({
    ...lead,
    wrapping: lead.agents && members.length > 0 && members.every((m) => m.state === "done" || m.state === "error" || m.state === "stopped"),
    ...(failed ? { failed: true } : {}),
  });
  const parentOf = (event: Input) => (typeof event.parent_tool_use_id === "string" ? event.parent_tool_use_id : null);

  const find = (id: unknown) => activity.find((a) => a.id === id);

  return {
    /** 한 줄 처리. changed: 화면 갱신 필요 / permission: 사용자에게 물어야 할 요청 */
    handle(line: string): { changed: boolean; permission?: PermissionRequest; rateLimits?: RateLimits } {
      let event: Input;
      try {
        event = JSON.parse(line);
      } catch {
        return { changed: false };
      }
      switch (event.type) {
        case "system":
          if (event.subtype === "init" && typeof event.session_id === "string") sessionId = event.session_id;
          if (event.subtype === "compact_boundary") compacted = true;
          if (event.subtype === "permission_denied") {
            const item = find(event.tool_use_id);
            if (item) {
              item.denied = true;
              item.output = String(event.message ?? "권한이 거부되었습니다.");
            }
            return { changed: true };
          }
          if (event.subtype === "task_notification") {
            team.taskNotification(event.tool_use_id, event.status, event.summary, event.task_id);
            return { changed: true };
          }
          return { changed: false };
        case "assistant": {
          const message = event.message as { content?: unknown[]; model?: unknown } | undefined;
          const parent = parentOf(event);
          team.model(parent, message?.model);
          for (const block of (message?.content ?? []) as { type: string; id?: string; text?: string; name?: string; input?: Input }[]) {
            // 팀원이 쓴 글은 총괄 답변에 섞지 않는다 (팀원의 보고는 Agent 도구 결과로 온다)
            if (block.type === "text" && block.text?.trim()) {
              if (parent) team.thinking(parent);
              else {
                texts.push(block.text.trim());
              }
            }
            if (block.type === "tool_use" && block.name) {
              const id = block.id ?? `tool-${activity.length}`;
              team.toolUse({ id, name: block.name, input: block.input ?? {}, parent });
              if (!parent) trackLead(block.name === "SendMessage" && team.has(id) ? "Agent" : block.name); // 다시 부른 팀원도 팀원을 부린 것
              activity.push({ id, ...describeTool(block.name, block.input ?? {}, root), ...(parent ? { by: team.entryOf(parent) } : {}) });
            }
          }
          return { changed: true };
        }
        case "user": {
          const content = (event.message as { content?: unknown } | undefined)?.content;
          if (!Array.isArray(content)) return { changed: false };
          for (const block of content as Input[]) {
            if (block.type !== "tool_result") continue;
            const text = toolResultText(block.content);
            team.toolResult({ toolUseId: String(block.tool_use_id ?? ""), text, isError: block.is_error === true, parent: parentOf(event), extra: event.tool_use_result });
            const item = find(block.tool_use_id);
            if (!item) continue;
            item.output = text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n… (잘림)` : text;
            item.isError = block.is_error === true;
          }
          return { changed: true };
        }
        case "control_request": {
          const request = (event.request ?? {}) as Input;
          if (request.subtype !== "can_use_tool" || typeof event.request_id !== "string") return { changed: false };
          const toolName = String(request.tool_name ?? "");
          const input = (request.input ?? {}) as Input;
          const byTeam = team.permission(request.tool_use_id);
          return {
            changed: byTeam,
            permission: {
              byRole: team.ownerRole(request.tool_use_id),
              requestId: event.request_id,
              toolName,
              description: typeof request.description === "string" ? request.description : undefined,
              input,
              summary: describeTool(toolName, input, root),
              suggestedRule: suggestedRule(request, toolName, input),
              questions: toolName === "AskUserQuestion" ? parseQuestions(input) : undefined,
            },
          };
        }
        case "rate_limit_event": {
          // 5시간·7일 사용량 (상단 사용량 막대용). 형식이 낯서면 무시한다
          const rateLimits = parseRateLimitEvent(event);
          if (rateLimits?.fiveHour) {
            firstFive ??= rateLimits.fiveHour;
            lastFive = rateLimits.fiveHour;
          }
          return rateLimits ? { changed: false, rateLimits } : { changed: false };
        }
        case "result":
          resultText = typeof event.result === "string" ? event.result : undefined;
          isError = event.is_error === true;
          if (typeof event.session_id === "string") sessionId = event.session_id;
          denials = Array.isArray(event.permission_denials) ? event.permission_denials.length : 0;
          team.finish(isError);
          stats = {
            durationMs: typeof event.duration_ms === "number" ? event.duration_ms : undefined,
            costUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : undefined,
            model: team.leadModel(),
            sessionPct: sessionPct(),
          };
          return { changed: true };
        default:
          return { changed: false };
      }
    },

    snapshot(): AgentProgress {
      const members = team.snapshot();
      return { text: texts.join("\n\n"), activity: activity.map((a) => ({ ...a })), team: members, auto: autoOf(members, false) };
    },

    finish(exit: AgentExit, stderr: string[]): AgentRunResult {
      const notes: string[] = [];
      team.finish(isError || exit.cancelled === true, true);
      const pct = sessionPct();
      if (stats && pct !== undefined) stats = { ...stats, sessionPct: pct };
      let text = texts.join("\n\n") || resultText || "";
      if (exit.cancelled) {
        notes.push("사용자가 실행을 중지했습니다.");
      } else if (resultText === undefined && exit.code !== 0) {
        isError = true;
        const tail = stderr.slice(-5).join("\n");
        text = text || `Claude Code가 비정상 종료되었습니다 (코드 ${exit.code ?? "알 수 없음"}).${tail ? `\n${tail}` : ""}`;
      } else if (isError && resultText) {
        text = resultText;
      }
      if (denials > 0) {
        notes.push(`실행하지 않은 작업이 ${denials}건 있습니다 (거부했거나 권한 설정 '${permissionLabel}' 때문).`);
      }
      const members = team.snapshot();
      return { text, activity: activity.map((a) => ({ ...a })), team: members, auto: autoOf(members, isError || exit.cancelled === true), sessionId, isError, cancelled: exit.cancelled, stats, notes, ...(compacted ? { compacted: true } : {}) };
    },
  };
}
