"use client";

// 공통 메모리 동기화 엔진 (데스크톱 전용).
// - 이 PC의 memories.json을 기준으로 동작하므로 오프라인에서도 조회·편집이 가능하다.
// - 동기화 폴더(Google Drive)에 접근할 수 있을 때: 다른 PC 스냅샷을 읽어 병합 → 이 PC 스냅샷을 쓴다.
// - 시점: 앱 시작, 30초마다, 메모리 변경 직후(1.5초 묶음), 창 포커스·네트워크 복귀 시.
// - 매번 에이전트용 메모리 파일(AIWORKSPACE_MEMORY.md)과 선택한 전역 CLI 파일을 갱신한다.
// - 공통 메모리는 글 한 덩어리 { text, updatedAt, updatedBy } — 나중에 쓴 쪽이 이긴다.
//   형식 번호(schema)가 낮은 옛 PC 파일은 덮어쓰기 후보에서 빼고, 더 높은 PC 파일이 있으면 "앱 업데이트" 안내를 띄운다.
// - 화면 설정 중 테마(prefs)도 같은 스냅샷에 담아 마지막 변경을 모든 PC에 반영한다.

import { useSyncExternalStore } from "react";
import { desktop, errorMessage, isDesktop } from "./desktop";
import { isNewerSchema, MEMORY_SCHEMA, newestMemory, sameMemory } from "./memory-merge";
import { buildGlobalMemoryPrompt, buildMemoryPrompt } from "./memory-prompt";
import { memoriesFromSnapshots, migrateMemoryStorage, readMemory } from "./memory-store";
import { getStored, setStored, subscribeStorage, whenStorageReady } from "./storage";
import type { Memory } from "./types";
import { DEFAULT_PREFS, normalizePrefs, type Prefs } from "./ui-prefs";

export interface SyncSettings {
  /** Google Drive 동기화 폴더 (예: G:\내 드라이브). null이면 동기화 끔 */
  folder: string | null;
  /** ~/.claude/CLAUDE.md 에도 반영 (AIWorkspace 밖에서 Claude Code를 써도 참고) */
  claudeGlobal: boolean;
}

export const DEFAULT_SYNC: SyncSettings = { folder: null, claudeGlobal: false };
export const SYNC_INTERVAL_MS = 30_000;
const CHANGE_DEBOUNCE_MS = 1_500;
const SNAPSHOT_SCHEMA = MEMORY_SCHEMA;

export interface SyncState {
  status: "idle" | "disabled" | "syncing" | "synced" | "offline" | "error";
  lastSyncAt: string | null;
  message: string | null;
  /** 동기화 폴더에서 확인한 기기 수 (이 PC 포함) */
  devices: number;
  exportPath: string | null;
}

let state: SyncState = { status: "idle", lastSyncAt: null, message: null, devices: 0, exportPath: null };
const listeners = new Set<() => void>();
let running: Promise<void> | null = null;
let queued = false;
let started = false;

function setState(patch: Partial<SyncState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function snapshotStamp(memory: Memory, prefs: Prefs) {
  return memory.updatedAt > prefs.updatedAt ? memory.updatedAt : prefs.updatedAt;
}

/** 저장된 값과 다르면 저장한다 */
function saveIfChanged(next: Memory) {
  const current = readMemory();
  if (isNewerSchema(current)) return;
  if (!sameMemory(next, current) || current.schema !== MEMORY_SCHEMA) setStored("memories", { ...next, schema: MEMORY_SCHEMA });
}

async function runSync() {
  await whenStorageReady();
  migrateMemoryStorage();
  const settings = getStored<SyncSettings>("sync", DEFAULT_SYNC);
  const device = getStored<{ id: string } | null>("device", null);
  const local = readMemory();
  let merged = local;

  if (!settings.folder || !device) {
    setState({ status: "disabled", message: null, devices: 0 });
  } else {
    const before = state;
    setState({ status: "syncing" });
    try {
      const snapshots = await desktop.memorySyncPull(settings.folder);
      const deviceIds = new Set<string>([device.id]);
      const localPrefs = normalizePrefs(getStored("prefs", DEFAULT_PREFS)) ?? DEFAULT_PREFS;
      let prefs = localPrefs;
      for (const s of snapshots) {
        const snap = s as { deviceId?: unknown; prefs?: unknown };
        if (typeof snap.deviceId === "string") deviceIds.add(snap.deviceId);
        const remotePrefs = normalizePrefs(snap.prefs);
        if (remotePrefs && remotePrefs.updatedAt > prefs.updatedAt) prefs = remotePrefs;
      }
      // 다른 PC에서 바꾼 테마가 더 최신이면 반영
      if (prefs !== localPrefs) setStored("prefs", prefs);
      // 나중에 쓴 쪽이 이긴다. 동기화 중 이 PC에서 학습했으면 그 최신 값도 후보에 넣는다
      const { memories, newer } = memoriesFromSnapshots(snapshots);
      const localNewer = isNewerSchema(local) || isNewerSchema(readMemory());
      if (localNewer) {
        // 이 PC 메모리가 더 새 형식이면 덮어쓰지도 올리지도 않는다 (읽기만)
        merged = readMemory();
      } else {
        merged = newestMemory([local, ...memories, readMemory()]);
        saveIfChanged(merged);
        await desktop.memorySyncPush(settings.folder, device.id, {
          schema: SNAPSHOT_SCHEMA,
          deviceId: device.id,
          // 내용이 바뀔 때만 파일이 바뀌도록 현재 시각 대신 마지막 수정 시각을 쓴다 (불필요한 Drive 업로드 방지)
          updatedAt: snapshotStamp(merged, prefs),
          memory: { ...merged, schema: MEMORY_SCHEMA },
          prefs,
        });
      }
      const outdated = newer > 0 || localNewer;
      setState({
        // 메시지는 동기화 화면에서 상태와 관계없이 빨간 글씨로 보이고, "error"는 경고 아이콘도 붙어 눈에 띈다
        status: outdated ? "error" : "synced",
        lastSyncAt: new Date().toISOString(),
        message: outdated ? "다른 PC가 더 새 버전입니다 — 이 PC의 앱을 업데이트하세요" : null,
        devices: deviceIds.size,
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      if (code === "SYNC_BUSY") {
        // 이전 동기화가 아직 끝나지 않아 건너뜀 — 오류가 아니므로 이전 상태로 되돌린다
        setState({ status: before.status === "syncing" ? "idle" : before.status });
      } else {
        setState({
          status: code === "SYNC_FOLDER_UNAVAILABLE" ? "offline" : "error",
          message: errorMessage(error),
        });
      }
    }
  }

  // 에이전트가 참고할 메모리 파일 갱신 (동기화 여부와 무관)
  await exportAgentMemory(merged, settings);
}

/** 에이전트용 메모리 파일(앱 지침 + 공통 메모리)과 선택한 전역 CLI 파일을 쓴다. Drive는 건드리지 않는다. 실패해도 던지지 않고 로그만 남긴다 */
async function exportAgentMemory(merged: Memory, settings: SyncSettings): Promise<void> {
  try {
    // 전역 CLAUDE.md(~/.claude)에 같은 메모리가 들어가면 Claude가 그 파일도 읽으므로 앱이 넘기는 파일에서는 목록을 뺀다 (두 번 들어가지 않게).
    // 전역 파일에 쓰지 못했으면(경로 없음·쓰기 실패) 목록을 다시 넣어 메모리가 빠지지 않게 한다.
    const globalMarkdown = buildGlobalMemoryPrompt(merged);
    const markdown = buildMemoryPrompt(merged);
    let result = await desktop.memoryExport(markdown, globalMarkdown, settings.claudeGlobal).catch(() => null);
    if (!result || (settings.claudeGlobal && !result.claudeGlobal)) {
      // (같은 설정으로 다시 호출: 앱 파일은 목록을 넣어 먼저 쓰고, 전역 파일 쓰기가 또 실패하면 오류만 기록한다)
      result = await desktop.memoryExport(markdown, globalMarkdown, settings.claudeGlobal);
    }
    setState({ exportPath: result.path });
  } catch (error) {
    console.error("[memory] 에이전트용 메모리 파일 갱신 실패", error);
  }
}

let exporting: Promise<void> | null = null;

/**
 * 이 앱을 켠 뒤 에이전트용 메모리 파일이 한 번이라도 써졌을 때 끝난다. 아직이면(처음 설치해 시작 동기화가 끝나기 전, 또는 실패했을 때) 곧바로 쓴다.
 * Drive 동기화는 기다리지 않는다 — 이 PC의 메모리로 파일만 쓰므로 Drive가 느리거나 끊겨 있어도 실행이 늦어지지 않는다.
 * 첫 실행에 앱 지침이 빠지지 않게 프로젝트 에이전트를 시작하기 전에 부른다.
 */
export function ensureMemoryExported(): Promise<void> {
  if (!isDesktop() || state.exportPath) return Promise.resolve();
  if (!exporting) {
    exporting = (async () => {
      await whenStorageReady();
      migrateMemoryStorage();
      await exportAgentMemory(readMemory(), getStored<SyncSettings>("sync", DEFAULT_SYNC));
    })().finally(() => {
      exporting = null;
    });
  }
  return exporting;
}

/** 지금 동기화. 실행 중이면 끝난 뒤 한 번 더 실행한다. */
export function syncMemoriesNow(): Promise<void> {
  if (!isDesktop()) return Promise.resolve();
  if (running) {
    queued = true;
    return running;
  }
  running = runSync()
    .catch((error) => console.error("[memory] 동기화 오류", error))
    .finally(() => {
      running = null;
      if (queued) {
        queued = false;
        void syncMemoriesNow();
      }
    });
  return running;
}

/** 앱 시작 시 한 번 호출. 주기·이벤트 기반 자동 동기화를 시작한다. */
export function startMemorySync() {
  if (started || !isDesktop()) return;
  started = true;

  let lastMemories: unknown = undefined;
  let lastSettings: unknown = undefined;
  let lastPrefs: unknown = undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = (delay: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void syncMemoriesNow(), delay);
  };

  void whenStorageReady().then(() => {
    lastMemories = getStored("memories", undefined);
    lastSettings = getStored("sync", undefined);
    lastPrefs = getStored("prefs", undefined);
    void syncMemoriesNow();
    // 메모리·테마·동기화 설정이 바뀌면 곧바로 동기화
    subscribeStorage(() => {
      const memories = getStored("memories", undefined);
      const settings = getStored("sync", undefined);
      const prefs = getStored("prefs", undefined);
      const settingsChanged = settings !== lastSettings;
      if (memories !== lastMemories || prefs !== lastPrefs || settingsChanged) {
        lastMemories = memories;
        lastSettings = settings;
        lastPrefs = prefs;
        schedule(settingsChanged ? 0 : CHANGE_DEBOUNCE_MS);
      }
    });
  });

  setInterval(() => void syncMemoriesNow(), SYNC_INTERVAL_MS);
  window.addEventListener("online", () => void syncMemoriesNow());
  window.addEventListener("focus", () => void syncMemoriesNow());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const SERVER_STATE: SyncState = { status: "idle", lastSyncAt: null, message: null, devices: 0, exportPath: null };

export function useMemorySyncState(): SyncState {
  return useSyncExternalStore(subscribe, () => state, () => SERVER_STATE);
}
