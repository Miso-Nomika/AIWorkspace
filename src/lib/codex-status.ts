"use client";

// Codex 설치·로그인 확인 결과 (데스크톱 전용). 앱을 켤 때 한 번 확인하고, "다시 확인"(recheck)을 누를 때만 다시 확인한다 (주기 확인 없음).

import { useSyncExternalStore } from "react";
import { desktop, isDesktop, type CodexStatus } from "./desktop";

interface State {
  status: CodexStatus | null;
  loading: boolean;
}

let state: State = { status: null, loading: false };
let requested = false;
const listeners = new Set<() => void>();
const SERVER_STATE: State = { status: null, loading: false };

function setState(next: State) {
  state = next;
  listeners.forEach((l) => l());
}

function check() {
  if (!isDesktop()) return;
  requested = true;
  setState({ ...state, loading: true });
  desktop
    .codexStatus()
    .then((status) => setState({ status, loading: false }))
    .catch((error) => {
      console.error("[codex] 확인 실패", error);
      setState({ status: { installed: false, loggedIn: false, detail: String(error) }, loading: false });
    });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!requested) check();
  return () => {
    listeners.delete(listener);
  };
}

export const CODEX_NEEDED = "Codex 설치·로그인 필요";

export function useCodexStatus() {
  const current = useSyncExternalStore(subscribe, () => state, () => SERVER_STATE);
  const s = current.status;
  return {
    ...current,
    /** 확인이 끝났고 설치·로그인이 모두 돼 있을 때만 true */
    ready: !!s && s.installed && s.loggedIn,
    /** 확인이 끝났는데 준비가 안 됐을 때만 true (확인 중에는 막지 않는다) */
    unavailable: !!s && !(s.installed && s.loggedIn),
    recheck: check,
  };
}
