import { useState } from 'react';
import { createPortal } from 'react-dom';
import { api, setToken } from '../api/client';
import { useAppContext } from '../context/AppContext';
import type { UserProfile } from '../types';

export function PasswordChangeModal({
  open,
  forced,
  onClose,
  onUpdated,
}: {
  open: boolean;
  forced: boolean;
  onClose: () => void;
  onUpdated: (user: UserProfile, expiresAt: string) => void;
}) {
  const { notify } = useAppContext();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!open || typeof document === 'undefined') return null;

  const lengthOk = newPassword.length >= 12;
  const matchOk = newPassword.length > 0 && newPassword === confirmPassword;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!lengthOk) {
      setError('New password must be at least 12 characters long.');
      return;
    }
    if (!matchOk) {
      setError('Confirmation password does not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.changePassword(currentPassword, newPassword);
      setToken(res.accessToken);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      onUpdated(res.user, res.expiresAt);
      notify('ok', 'Password rotated successfully and active session refreshed.');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to rotate password.');
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="pwd-modal-title">
      <div className="modal-card">
        <div className="card-header-row">
          <h2 id="pwd-modal-title" style={{ margin: 0 }}>
            {forced ? 'Password Update Required' : 'Change Password'}
          </h2>
          {!forced && (
            <button type="button" className="btn btn-sm" onClick={onClose}>
              Cancel
            </button>
          )}
        </div>

        {forced && (
          <div className="alert alert-warn" role="status">
            An administrator issued a temporary password for your account. Rotate your password before continuing.
          </div>
        )}
        {error && <div className="alert alert-error" role="alert">{error}</div>}

        <form onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="curPwd">Current / Temporary Password</label>
            <input
              id="curPwd"
              type="password"
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="newPwd">New Password (&gt;= 12 characters)</label>
            <input
              id="newPwd"
              type="password"
              required
              minLength={12}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
            <span className={`field-hint ${lengthOk ? 'field-hint-ok' : ''}`}>
              {lengthOk ? 'Length requirement met (12+ chars).' : `${newPassword.length}/12 characters minimum`}
            </span>
          </div>
          <div className="field">
            <label htmlFor="confPwd">Confirm New Password</label>
            <input
              id="confPwd"
              type="password"
              required
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
            {confirmPassword && (
              <span className={`field-hint ${matchOk ? 'field-hint-ok' : 'field-hint-warn'}`}>
                {matchOk ? 'Passwords match.' : 'Passwords do not match yet.'}
              </span>
            )}
          </div>
          <div className="page-actions">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Updating…' : 'Update Password'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
