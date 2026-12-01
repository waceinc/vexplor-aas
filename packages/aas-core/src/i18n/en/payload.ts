/** English dictionary — picking a value out of a message body (payload-path.ts, `vxp_payloadPath`, 2.13.0). Key = the original Korean text verbatim */
export const EN_PAYLOAD: Record<string, string> = {
  "값 경로가 비었습니다.": "The value path is empty.",
  "값 경로가 너무 깁니다({0}자 넘음).": "The value path is too long (over {0} characters).",
  "값 경로를 읽지 못했습니다: {0} — 예: data[0] · data.hr1 · [-1].data[0]": "Could not read the value path: {0} — e.g. data[0] · data.hr1 · [-1].data[0]",
  "값 경로의 단계가 너무 많습니다({0}단계 넘음).": "The value path has too many steps (over {0}).",
  "값 없음 — 받은 본문에 {0} 이(가) 없습니다(경로 {1}).": "No value — the received body has no {0} (path {1}).",
  "값 없음 — 경로 {0} 의 값이 비어 있습니다(null).": "No value — the value at path {0} is empty (null).",
  "{0}의 값 경로: {1}": "Value path of {0}: {1}",
};
