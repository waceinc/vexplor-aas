/**
 * External app connections (vexplor.connect/1) — an app such as DataFlows asks for a read token; the admin compares the
 * code the app shows with the one here, ticks the scopes to give and approves, or denies. Connections can be revoked.
 *
 * Important: compare the code before approving. Anyone who can reach the server can make a request with any app name —
 *    the code is what ties this row to the app the person is looking at. The row named by the page address
 *    (`?code=`) is marked, but the person still reads the code.
 * Important: the list refreshes every few seconds while the tab is open — a request lives 10 minutes, and the person
 *    usually arrives here from the app's link moments after it was made.
 */
import { useEffect, useState } from 'react';
import { CONNECT_SCOPES, connectApi, type ConnectGrant, type ConnectRequest, type ConnectScope } from '../../api/connect.js';
import { isMissingRoute } from '../../api/integration.js';
import { fill, tr } from '../../i18n.js';
import { ErrorNote, when } from './common.js';

const REFRESH_MS = 5_000;

function scopeLabel(scope: ConnectScope): string {
  if (scope === 'aas:read') return tr('AAS 읽기 (파일 목록 · Part 2 API)');
  if (scope === 'values:read') return tr('수집 값 읽기 (시계열 · 실시간)');
  return tr('이벤트 읽기 (변경 피드)');
}

function remaining(expiresAt: string, now: number): string {
  const seconds = Math.max(0, Math.round((Date.parse(expiresAt) - now) / 1000));
  return fill(tr('{0}분 {1}초'), { 0: Math.floor(seconds / 60), 1: seconds % 60 });
}

interface RowProps {
  item: ConnectRequest;
  now: number;
  onDecided: (notice: string) => void;
  onError: (error: unknown) => void;
}

function RequestRow({ item, now, onDecided, onError }: RowProps): React.JSX.Element {
  const [picked, setPicked] = useState<ConnectScope[]>(item.scopes);
  const [busy, setBusy] = useState(false);
  const pending = item.status === 'pending';

  const act = async (approve: boolean): Promise<void> => {
    setBusy(true);
    try {
      if (approve) {
        await connectApi.approve(item.id, CONNECT_SCOPES.filter((scope) => picked.includes(scope)));
        onDecided(fill(tr('{0} 의 연결을 승인했습니다. 앱이 몇 초 안에 토큰을 받아 갑니다.'), { 0: item.appName }));
      } else {
        await connectApi.deny(item.id);
        onDecided(fill(tr('{0} 의 연결을 거부했습니다.'), { 0: item.appName }));
      }
    } catch (caught) {
      onError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <tr className={item.highlight ? 'highlight' : ''} aria-current={item.highlight ? 'true' : undefined}>
      <td className="mono">{item.userCode ?? '—'}</td>
      <td>
        <b>{item.appName}</b>
        {item.appUrl && <div className="mono wrap">{item.appUrl}</div>}
      </td>
      <td className="mono">{item.remoteAddress ?? '—'}</td>
      <td>
        <div className="connect-scopes">
          {item.scopes.map((scope) => (
            <label key={scope} className="check">
              <input
                type="checkbox"
                disabled={!pending || busy}
                checked={pending ? picked.includes(scope) : (item.approvedScopes ?? []).includes(scope)}
                onChange={(event) => setPicked((current) => (event.target.checked ? [...current, scope] : current.filter((entry) => entry !== scope)))}
              />
              <span>
                {scopeLabel(scope)} <span className="mono">{scope}</span>
              </span>
            </label>
          ))}
        </div>
      </td>
      <td>{remaining(item.expiresAt, now)}</td>
      <td>
        {pending ? (
          <div className="row-buttons wrap">
            <button type="button" className="primary" disabled={busy || picked.length === 0} onClick={() => void act(true)}>
              {tr('승인')}
            </button>
            <button type="button" disabled={busy} onClick={() => void act(false)}>
              {tr('거부')}
            </button>
          </div>
        ) : item.status === 'approved' ? (
          <span className="note ok">{tr('승인함 — 앱이 받아 가기를 기다립니다')}</span>
        ) : (
          <span className="note warning">{tr('거부함')}</span>
        )}
      </td>
    </tr>
  );
}

export function AppsTab({ code }: { code?: string }): React.JSX.Element {
  const [requests, setRequests] = useState<ConnectRequest[]>();
  const [grants, setGrants] = useState<ConnectGrant[]>();
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const [generation, setGeneration] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  /** The linked request was on screen once — when it disappears after approval, that is success, not "not found" */
  const [linkedSeen, setLinkedSeen] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = (): void => {
      Promise.all([connectApi.requests(code), connectApi.grants()])
        .then(([nextRequests, nextGrants]) => {
          if (!alive) return;
          setRequests(nextRequests.items);
          if (nextRequests.items.some((item) => item.highlight)) setLinkedSeen(true);
          setGrants(nextGrants.items);
        })
        .catch((caught: unknown) => {
          if (!alive) return;
          if (isMissingRoute(caught)) setMissing(true);
          else setError(caught);
        });
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [code, generation]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  const decided = (text: string): void => {
    setError(undefined);
    setNotice(text);
    setGeneration((value) => value + 1);
  };

  const revoke = async (grant: ConnectGrant): Promise<void> => {
    if (!window.confirm(fill(tr('{0} 의 연결을 해지합니다. 이 앱은 더는 읽지 못합니다. 계속하시겠습니까?'), { 0: grant.appName }))) return;
    setError(undefined);
    try {
      await connectApi.revoke(grant.grantId);
      decided(fill(tr('{0} 의 연결을 해지했습니다.'), { 0: grant.appName }));
    } catch (caught) {
      setError(caught);
    }
  };

  if (missing) return <p className="hint">{tr('이 서버에서는 외부 앱 연결이 꺼져 있습니다(CONNECT=off · 체험 서버 · 이전 버전).')}</p>;

  const marked = code !== undefined && !linkedSeen && requests !== undefined && !requests.some((item) => item.highlight);
  return (
    <div className="integration-tab">
      <p className="hint">
        {tr('DataFlows 같은 앱이 이 서버의 데이터를 읽겠다고 요청하면 여기에 나타납니다. 앱 화면의 코드와 같은지 확인하고, 줄 범위를 고른 뒤 승인하십시오. 앱은 읽기만 할 수 있습니다.')}
      </p>
      <ErrorNote error={error} />
      {notice && <p className="note ok">{notice}</p>}
      {marked && <p className="note warning">{fill(tr('코드 {0} 인 요청이 없습니다 — 만료되었거나 이미 처리되었습니다. 앱에서 다시 연결하십시오.'), { 0: code })}</p>}
      <section>
        <h3>{tr('승인을 기다리는 요청')}</h3>
        {requests && requests.length === 0 && <p className="hint">{tr('없습니다.')}</p>}
        {requests && requests.length > 0 && (
          <div className="table-scroll">
            <table className="integration-table">
              <thead>
                <tr>
                  <th>{tr('코드')}</th>
                  <th>{tr('앱')}</th>
                  <th>{tr('요청한 주소')}</th>
                  <th>{tr('범위')}</th>
                  <th>{tr('남은 시간')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {requests.map((item) => (
                  <RequestRow key={item.id} item={item} now={now} onDecided={decided} onError={setError} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section>
        <h3>{tr('연결된 앱')}</h3>
        {grants && grants.length === 0 && <p className="hint">{tr('없습니다.')}</p>}
        {grants && grants.length > 0 && (
          <div className="table-scroll">
            <table className="integration-table">
              <thead>
                <tr>
                  <th>{tr('앱')}</th>
                  <th>{tr('범위')}</th>
                  <th>{tr('연결한 때')}</th>
                  <th>{tr('마지막 사용')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {grants.map((grant) => (
                  <tr key={grant.grantId}>
                    <td>
                      <b>{grant.appName}</b>
                      {grant.appUrl && <div className="mono wrap">{grant.appUrl}</div>}
                    </td>
                    <td className="mono">{grant.scopes.join(', ')}</td>
                    <td>
                      {when(grant.createdAt)}
                      {grant.approvedBy && <div className="hint">{fill(tr('승인: {0}'), { 0: grant.approvedBy })}</div>}
                    </td>
                    <td>{grant.lastUsedAt ? when(grant.lastUsedAt) : tr('아직 쓰지 않음')}</td>
                    <td>
                      <button type="button" onClick={() => void revoke(grant)}>
                        {tr('해지')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
