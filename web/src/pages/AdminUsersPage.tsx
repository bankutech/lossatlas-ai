import { useCallback, useEffect, useState } from 'react';
import { api, isAbortError } from '../api/client';
import { useAppContext } from '../context/AppContext';
import type { AdminUserRow, Role } from '../types';

const ROLES: Role[] = ['VIEWER', 'ENGINEER', 'REVIEWER', 'ADMIN'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function generateStrongPassword(): string {
  const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const buf = new Uint32Array(16);
  crypto.getRandomValues(buf);
  return Array.from(buf, (n) => charset[n % charset.length]).join('');
}

export function AdminUsersPage({ role, currentUserId }: { role: Role; currentUserId: string }) {
  const { notify, systemStatus, refreshBadges } = useAppContext();

  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [userSearch, setUserSearch] = useState('');

  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [mustChange, setMustChange] = useState(true);
  const [newRole, setNewRole] = useState<Role>('ENGINEER');
  const [externalSub, setExternalSub] = useState('');

  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [tempCreds, setTempCreds] = useState<{ label: string; secret: string } | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [loading, setLoading] = useState(role === 'ADMIN');
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (role !== 'ADMIN') return;
      setLoading(true);
      try {
        const res = await api.listAdminUsers({ q: userSearch.trim() || undefined, limit: 50 }, signal);
        setUsers(res.items);
        setNextCursor(res.nextCursor ?? null);
      } catch (e) {
        if (!isAbortError(e)) setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Unable to fetch users.' });
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [role, userSearch],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void refresh(controller.signal);
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [refresh]);

  if (role !== 'ADMIN') {
    return (
      <div className="alert alert-warn" role="alert">
        <strong>Admin role required.</strong> User governance is restricted to administrators (enforced server-side).
      </div>
    );
  }

  const extTrimmed = externalSub.trim();
  const extInvalid = extTrimmed.length > 0 && !UUID_RE.test(extTrimmed);
  const pwdOk = password.length === 0 ? extTrimmed.length > 0 : password.length >= 12;

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (extInvalid) {
      setMsg({ kind: 'error', text: 'Entra ID OID must be a valid UUID GUID.' });
      return;
    }
    if (!pwdOk) {
      setMsg({ kind: 'error', text: 'Local accounts require a password of at least 12 characters.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    setInviteLink(null);
    try {
      await api.createAdminUser({
        email: email.trim(),
        displayName: displayName.trim(),
        password: password || undefined,
        role: newRole,
        externalSub: extTrimmed || undefined,
        mustChangePassword: password ? mustChange : false,
      });
      if (password) {
        setTempCreds({ label: `Initial credentials for ${email.trim()}`, secret: password });
      }
      setEmail('');
      setDisplayName('');
      setPassword('');
      setExternalSub('');
      const okText = 'User provisioned and recorded in immutable audit log.';
      setMsg({ kind: 'ok', text: okText });
      notify('ok', okText);
      await refresh();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to create user.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleSendInvite() {
    if (!email.trim() || !displayName.trim()) {
      setMsg({ kind: 'error', text: 'Enter Work Email and Display Name to generate an invite link.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.createUserInvite({
        email: email.trim(),
        displayName: displayName.trim(),
        role: newRole,
      });
      const fullUrl = `${window.location.origin}${res.invitePath}`;
      setInviteLink(fullUrl);
      setEmail('');
      setDisplayName('');
      notify('ok', 'Generated single-use onboarding invite link (expires in 72h).');
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Unable to create invite link.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleResetPassword(u: AdminUserRow) {
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.resetUserPassword(u.id);
      setTempCreds({ label: `Temporary password for ${u.email} (expires upon login change)`, secret: res.temporaryPassword });
      notify('ok', `Password reset for ${u.email}; existing tokens revoked.`);
      await refresh();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Password reset failed.' });
    } finally {
      setBusy(false);
    }
  }

  async function updateRow(id: string, payload: { role?: string; isActive?: boolean; unlockAccount?: boolean }) {
    setBusy(true);
    setMsg(null);
    try {
      await api.updateAdminUser(id, payload);
      notify('ok', 'User updated cleanly (token_version rotated on role/activation change).');
      await refresh();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Update failed.' });
    } finally {
      setBusy(false);
    }
  }

  async function triggerReembed() {
    setBusy(true);
    try {
      const res = await api.reembedMismatched();
      notify('ok', `Queued ${res.queuedCount} document(s) for re-embedding under ${res.targetModel}.`);
      refreshBadges();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to queue corpus re-embed.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>User &amp; Identity Access Governance</h1>
          <p>Provision accounts, generate onboarding invites, reset compromised passwords, manage Entra ID OIDs, and maintain corpus embeddings.</p>
        </div>
      </div>

      {msg && (
        <div role={msg.kind === 'error' ? 'alert' : 'status'} className={`alert ${msg.kind === 'error' ? 'alert-error' : 'alert-ok'}`}>
          {msg.text}
        </div>
      )}

      {inviteLink && (
        <div className="alert alert-info" role="status">
          <div>
            <strong>One-Time Invite URL (72h expiry):</strong> <code style={{ wordBreak: 'break-all' }}>{inviteLink}</code>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => {
              void navigator.clipboard.writeText(inviteLink);
              notify('info', 'Copied invite URL to clipboard.');
            }}
          >
            Copy Invite Link
          </button>
        </div>
      )}

      {tempCreds && (
        <div className="alert alert-warn" role="status">
          <div>
            <strong>{tempCreds.label}:</strong> <code>{tempCreds.secret}</code>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              void navigator.clipboard.writeText(tempCreds.secret);
              notify('info', 'Copied temporary password to clipboard.');
            }}
          >
            Copy Password
          </button>
        </div>
      )}

      {(systemStatus?.mismatchedEmbedderDocsCount ?? 0) > 0 && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-header-row">
            <div>
              <h3 style={{ margin: 0 }}>Embedding Space Maintenance</h3>
              <p style={{ margin: '4px 0 0', fontSize: '0.84rem', color: 'var(--muted)' }}>
                {systemStatus!.mismatchedEmbedderDocsCount} incident(s) differ from active model <code>{systemStatus!.embedderModel}</code>.
              </p>
            </div>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={triggerReembed}>
              Re-embed Mismatched Corpus
            </button>
          </div>
        </div>
      )}

      <div className="card">
        <h2>Provision or Invite User Account</h2>
        <form onSubmit={handleCreate}>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="uEmail">Work Email</label>
              <input id="uEmail" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="uName">Display Name</label>
              <input id="uName" type="text" required value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="uRole">Role</label>
              <select id="uRole" value={newRole} onChange={(e) => setNewRole(e.target.value as Role)}>
                {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="uPwd">Local Password (&gt;=12 chars unless Entra OID set)</label>
              <div className="input-row">
                <input id="uPwd" type="text" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Optional if Entra OID or Invite used" />
                <button type="button" className="btn btn-sm" onClick={() => setPassword(generateStrongPassword())}>
                  Generate
                </button>
              </div>
              {password.length > 0 && (
                <span className={`field-hint ${password.length >= 12 ? 'field-hint-ok' : 'field-hint-warn'}`}>
                  {password.length >= 12 ? 'Meets 12-character minimum.' : `${password.length}/12 chars required`}
                </span>
              )}
            </div>
            <div className="field">
              <label htmlFor="uOid">Microsoft Entra ID OID (optional UUID)</label>
              <input id="uOid" type="text" value={externalSub} onChange={(e) => setExternalSub(e.target.value)} placeholder="e.g., 11111111-2222-3333-4444-555555555555" />
              {extInvalid && <span className="field-hint field-hint-warn">Invalid UUID format.</span>}
            </div>
          </div>

          <div className="page-actions" style={{ justifyContent: 'space-between' }}>
            <label style={{ fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={mustChange} onChange={(e) => setMustChange(e.target.checked)} />
              Require password change at first login
            </label>
            <div className="page-actions">
              <button type="button" className="btn" disabled={busy} onClick={handleSendInvite}>
                Generate Invite Link
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                Create Account Directly
              </button>
            </div>
          </div>
        </form>
      </div>

      <div className="card">
        <div className="card-header-row">
          <h2 style={{ margin: 0 }}>Registered Accounts ({users.length})</h2>
          <input
            aria-label="Search accounts by email or name"
            type="search"
            placeholder="Filter users…"
            value={userSearch}
            onChange={(e) => setUserSearch(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.84rem' }}
          />
        </div>

        {loading ? (
          <div className="empty" role="status">Loading accounts…</div>
        ) : (
          <div className="table-wrap">
            <table className="responsive-table">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Entra OID</th>
                  <th>Security State</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => {
                  const isSelf = u.id === currentUserId;
                  const isLocked = Boolean(u.lockedUntil && new Date(u.lockedUntil).getTime() > Date.now());
                  return (
                    <tr key={u.id}>
                      <td data-label="User">
                        <strong>{u.displayName}</strong>
                        <div className="mono" style={{ fontSize: '0.75rem', color: 'var(--subtle)' }}>{u.email}</div>
                      </td>
                      <td data-label="Role">
                        <select
                          aria-label={`Role for ${u.email}`}
                          disabled={busy || isSelf}
                          value={u.role}
                          onChange={(e) => updateRow(u.id, { role: e.target.value })}
                        >
                          {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                        </select>
                      </td>
                      <td data-label="Status">
                        <span className={`badge ${u.isActive ? 'badge-verified' : 'badge-rejected'}`}>
                          {u.isActive ? 'ACTIVE' : 'DISABLED'}
                        </span>
                      </td>
                      <td data-label="Entra OID" className="mono" style={{ fontSize: '0.74rem' }}>{u.externalSub || '—'}</td>
                      <td data-label="Security" className="mono" style={{ fontSize: '0.74rem' }}>
                        {isLocked ? 'LOCKED (423)' : u.failedLoginAttempts > 0 ? `${u.failedLoginAttempts} fail(s)` : u.mustChangePassword ? 'PWD_ROTATE_DUE' : 'OK'}
                      </td>
                      <td data-label="Actions">
                        <div className="page-actions">
                          {!isSelf && (
                            <button
                              type="button"
                              className={`btn btn-sm ${u.isActive ? 'btn-danger' : 'btn-success'}`}
                              disabled={busy}
                              onClick={() => updateRow(u.id, { isActive: !u.isActive })}
                            >
                              {u.isActive ? 'Disable' : 'Enable'}
                            </button>
                          )}
                          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => handleResetPassword(u)}>
                            Reset Password
                          </button>
                          {(isLocked || u.failedLoginAttempts > 0) && (
                            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => updateRow(u.id, { unlockAccount: true })}>
                              Unlock
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {nextCursor && (
          <div style={{ marginTop: 12, textAlign: 'center' }}>
            <button
              type="button"
              className="btn"
              disabled={loadingMore}
              onClick={() => {
                setLoadingMore(true);
                api.listAdminUsers({ q: userSearch.trim() || undefined, cursor: nextCursor, limit: 50 })
                  .then((r) => {
                    setUsers((p) => [...p, ...r.items]);
                    setNextCursor(r.nextCursor ?? null);
                  })
                  .finally(() => setLoadingMore(false));
              }}
            >
              {loadingMore ? 'Loading…' : 'Load More Users'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
