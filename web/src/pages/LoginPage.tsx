import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, isAbortError, setToken } from '../api/client';
import type { AuthConfig, UserProfile } from '../types';

export function LoginPage({
  onLogin,
  sessionNotice,
}: {
  onLogin: (user: UserProfile, expiresAt: string) => void;
  sessionNotice?: string | null;
}) {
  const [searchParams] = useSearchParams();
  const inviteToken = searchParams.get('token');

  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api.authConfig(controller.signal)
      .then(setAuthConfig)
      .catch((err) => {
        if (!isAbortError(err)) setAuthConfig(null);
      });
    return () => controller.abort();
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (inviteToken) {
        const res = await api.acceptInvite(inviteToken, displayName.trim(), password);
        setToken(res.accessToken);
        onLogin(res.user, res.expiresAt);
      } else {
        const res = await api.login(email.trim(), password);
        setToken(res.accessToken);
        onLogin(res.user, res.expiresAt);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--primary)' }}>
            Independent Engineering Research Prototype
          </div>
          <h1 style={{ margin: '4px 0', fontSize: '1.5rem', letterSpacing: '-0.02em' }}>LossAtlas AI</h1>
          <p style={{ margin: 0, color: 'var(--muted)', fontSize: '0.86rem' }}>
            Evidence-grounded industrial incident intelligence &amp; uncertainty-aware knowledge graph.
          </p>
        </div>

        <div className="alert alert-warn" style={{ fontSize: '0.78rem' }}>
          Not affiliated with FM (Factory Mutual). Uses public-domain / synthetic demo reports only. AI outputs remain unverified until approved by a human reviewer.
        </div>

        {sessionNotice && !error && <div className="alert alert-warn" role="status">{sessionNotice}</div>}
        {error && <div className="alert alert-error" role="alert">{error}</div>}

        <form onSubmit={handleSubmit}>
          {inviteToken ? (
            <>
              <div className="alert alert-info" role="status">
                Complete your invited account setup below (12+ character password required).
              </div>
              <div className="field">
                <label htmlFor="inviteName">Full Display Name</label>
                <input
                  id="inviteName"
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="e.g., Dana Rivera (PE)"
                />
              </div>
            </>
          ) : (
            <div className="field">
              <label htmlFor="email">Work email</label>
              <input
                id="email"
                type="email"
                required
                placeholder="name@company.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
              />
            </div>
          )}

          <div className="field">
            <label htmlFor="password">{inviteToken ? 'Choose password (>= 12 chars)' : 'Password'}</label>
            <div className="input-row">
              <input
                id="password"
                type={showPassword ? 'text' : 'password'}
                required
                minLength={inviteToken ? 12 : undefined}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={inviteToken ? 'new-password' : 'current-password'}
              />
              <button
                type="button"
                className="btn btn-sm"
                aria-pressed={showPassword}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword((v) => !v)}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
          </div>

          {(authConfig?.localEnabled ?? true) && (
            <button type="submit" className="btn btn-primary btn-full" disabled={busy}>
              {busy ? 'Authenticating…' : inviteToken ? 'Activate Account & Sign in' : 'Sign in'}
            </button>
          )}
        </form>

        {authConfig?.entraEnabled && (
          <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
            <button
              type="button"
              className="btn btn-full"
              onClick={() => {
                setError(
                  `Entra ID SSO is configured (${authConfig.authMode} mode, Client ID: ${authConfig.entraClientId}). Authenticate via your enterprise OIDC bearer flow or MSAL redirect.`,
                );
              }}
            >
              Sign in with Microsoft Entra ID SSO
            </button>
          </div>
        )}

        {authConfig?.showDevSeedHint && !inviteToken && (
          <div style={{ marginTop: 14, fontSize: '0.75rem', color: 'var(--subtle)', lineHeight: 1.5 }}>
            Development demo roles enabled via <code>SEED_DEMO_USERS</code>: <code>viewer@</code>, <code>engineer@</code>, <code>reviewer@</code>, <code>admin@lossatlas.local</code>.
          </div>
        )}
      </div>
    </div>
  );
}
