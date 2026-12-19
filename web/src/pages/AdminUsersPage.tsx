import { useEffect, useState } from 'react';
import { api, isAbortError } from '../api/client';
import type { AdminUserRow, Role } from '../types';

const ROLES: Role[] = ['VIEWER', 'ENGINEER', 'REVIEWER', 'ADMIN'];

export function AdminUsersPage({ role, currentUserId }: { role: Role; currentUserId: string }) {
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [newRole, setNewRole] = useState<Role>('ENGINEER');
  const [externalSub, setExternalSub] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [loading, setLoading] = useState(role === 'ADMIN');
  const [busy, setBusy] = useState(false);

  async function refresh(signal?: AbortSignal) {
    if (role !== 'ADMIN') return;
    setLoading(true);
    try {
      const res = await api.listAdminUsers(signal);
      setUsers(res.items);
    } catch (e) {
      if (!isAbortError(e)) setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Unable to fetch users.' });
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal);
    return () => controller.abort();
  }, [role]);

  if (role !== 'ADMIN') {
    return (
      <div className="alert alert-warn" role="alert">
        <strong>Admin role required.</strong> User governance is restricted to administrators (enforced server-side).
      </div>
    );
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api.createAdminUser({
        email: email.trim(),
        displayName: displayName.trim(),
        password: password || undefined,
        role: newRole,
        externalSub: externalSub.trim() || undefined,
      });
      setEmail('');
      setDisplayName('');
      setPassword('');
      setExternalSub('');
      setMsg({ kind: 'ok', text: 'User provisioned and recorded in immutable audit log.' });
      await refresh();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to create user.' });
    } finally {
      setBusy(false);
    }
  }

  async function updateRow(id: string, payload: { role?: string; isActive?: boolean; unlockAccount?: boolean }) {
    setBusy(true);
    setMsg(null);
    try {
      await api.updateAdminUser(id, payload);
      setMsg({ kind: 'ok', text: 'User updated cleanly (token_version rotated on role/activation change).' });
      await refresh();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Update failed.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>User &amp; Identity Access Governance</h1>
          <p>Provision local or Microsoft Entra ID accounts, enforce RBAC roles, clear lockouts, and revoke tokens cleanly.</p>
        </div>
      </div>

      {msg && (
        <div role={msg.kind === 'error' ? 'alert' : 'status'} className={`alert ${msg.kind === 'error' ? 'alert-error' : 'alert-ok'}`}>
          {msg.text}
        </div>
      )}

      <div className="card">
        <h2>Provision User Account</h2>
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
              <input id="uPwd" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Optional if Entra OID provided" />
            </div>
            <div className="field">
              <label htmlFor="uOid">Microsoft Entra ID OID (optional)</label>
              <input id="uOid" type="text" value={externalSub} onChange={(e) => setExternalSub(e.target.value)} placeholder="e.g., 11111111-2222-..." />
            </div>
          </div>
          <button type="submit" className="btn btn-primary" disabled={busy}>Create Account</button>
        </form>
      </div>

      <div className="card">
        <h2>Registered Accounts ({users.length})</h2>
        {loading ? (
          <div className="empty" role="status">Loading accounts…</div>
        ) : (
          <div className="table-wrap">
            <table>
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
                  const isLocked = Boolean(u.locked_until && new Date(u.locked_until).getTime() > Date.now());
                  return (
                    <tr key={u.id}>
                      <td>
                        <strong>{u.display_name}</strong>
                        <div className="mono" style={{ fontSize: '0.75rem', color: 'var(--subtle)' }}>{u.email}</div>
                      </td>
                      <td>
                        <select
                          aria-label={`Role for ${u.email}`}
                          disabled={busy || isSelf}
                          value={u.role}
                          onChange={(e) => updateRow(u.id, { role: e.target.value })}
                        >
                          {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                        </select>
                      </td>
                      <td>
                        <span className={`badge ${u.is_active ? 'badge-verified' : 'badge-rejected'}`}>
                          {u.is_active ? 'ACTIVE' : 'DISABLED'}
                        </span>
                      </td>
                      <td className="mono" style={{ fontSize: '0.74rem' }}>{u.external_sub || '—'}</td>
                      <td className="mono" style={{ fontSize: '0.74rem' }}>
                        {isLocked ? 'LOCKED (423)' : (u.failed_login_attempts ?? 0) > 0 ? `${u.failed_login_attempts} fail(s)` : 'OK'}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {!isSelf && (
                            <button
                              type="button"
                              className={`btn btn-sm ${u.is_active ? 'btn-danger' : 'btn-success'}`}
                              disabled={busy}
                              onClick={() => updateRow(u.id, { isActive: !u.is_active })}
                            >
                              {u.is_active ? 'Disable' : 'Enable'}
                            </button>
                          )}
                          {(isLocked || (u.failed_login_attempts ?? 0) > 0) && (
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
      </div>
    </div>
  );
}
