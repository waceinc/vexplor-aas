/**
 * Startup warnings about weak access settings (2.15.0) — printed, never refused, in this version.
 *
 * Why a separate module: the startup log is the one place an operator who deployed and walked away gets told. The
 * decisions are kept here as a pure function so they are tested, not just eyeballed in a log.
 *
 *  - An API key shorter than 20 characters (SECURITY.md asks for at least 20) — key checks have no attempt limit, so a
 *    short key falls to guessing. The next version refuses to start with one.
 *  - A setup code (`AAS_SETUP_CODE`) shorter than 12 characters — the generated one is 12 hex characters (48 bits).
 *  - No accounts, no API keys and a server reachable from other computers: until the first administrator exists anyone
 *    on the network reads, changes and deletes. The next version refuses file requests in that state.
 */
import { fill, tr } from '@aas/core';

import type { AuthConfig } from './auth.js';

export const MIN_TOKEN_LENGTH = 20;
export const MIN_SETUP_CODE_LENGTH = 12;

export interface StartupState {
  auth: AuthConfig;
  env: Record<string, string | undefined>;
  /** Accounts in the store at startup */
  userCount: number;
  /** Listening on this computer only (protected mode) */
  protectedBind: boolean;
  demo: boolean;
}

/** `[WARN]` lines for the startup log, in order; empty when nothing is weak */
export function startupWarnings(state: StartupState): string[] {
  const lines: string[] = [];
  const short = [...state.auth.tokens, ...state.auth.readOnlyTokens].filter((token) => [...token].length < MIN_TOKEN_LENGTH).length;
  if (short > 0) {
    lines.push(
      fill(tr('API 키 {0}개가 {1}자보다 짧습니다 — 짧은 키는 대입으로 뚫립니다. openssl rand -base64 24 로 만든 값으로 바꾸십시오. 다음 버전부터는 짧은 키로 기동하지 않습니다.'), {
        0: short,
        1: MIN_TOKEN_LENGTH,
      }),
    );
  }
  const code = state.env['AAS_SETUP_CODE']?.trim();
  if (code && [...code].length < MIN_SETUP_CODE_LENGTH) {
    lines.push(
      fill(tr('AAS_SETUP_CODE 가 {0}자보다 짧습니다 — 짐작하기 쉬운 코드로는 첫 관리자를 남이 먼저 만들 수 있습니다. 비워 두면 서버가 무작위 코드를 만듭니다. 다음 버전부터는 짧은 코드로 기동하지 않습니다.'), {
        0: MIN_SETUP_CODE_LENGTH,
      }),
    );
  }
  const open = state.auth.tokens.length === 0 && state.auth.readOnlyTokens.length === 0 && state.userCount === 0;
  if (open && !state.protectedBind && !state.demo) {
    lines.push(tr('계정도 API 키도 없이 다른 컴퓨터에 열려 있습니다 — 첫 관리자를 만들기 전까지 같은 망의 누구나 파일을 읽고 고치고 지울 수 있습니다.'));
    lines.push(tr('화면의 「첫 관리자 만들기」에서 위 [SETUP] 줄의 설치 코드로 관리자 계정을 만드십시오. 다음 버전부터는 첫 관리자를 만들기 전까지 파일 요청을 받지 않습니다.'));
  }
  return lines;
}
