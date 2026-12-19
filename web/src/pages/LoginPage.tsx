import { useState } from 'react';
import { api, setToken } from '../api/client';
import type { UserProfile } from '../types';

export function LoginPage({ onLogin, sessionNotice }: { onLogin: (user: UserProfile) => void; sessionNotice?: string | null }) {
  const [email, setEmail] = useState('reviewer@lossatlas.local');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.login(email, password);
      setToken(res.accessToken);
      onLogin(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div style={{ marginBottom: 18 }}>
          <div style={{ fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--primary)' }}>
            Independent Engineering Research Prototype
          </div>
          <h1 style={{ margin: '4px 0', fontSize: '1.5rem', letterSpacing: '-0.02em' }}>LossAtlas AI</h1>
          <p style={{ margin: 0, color: 'var(--muted)', fontSize: '0.86rem' }}>
            Evidence-grounded industrial incident intelligence &amp; uncertainty-aware knowledge graph.
          </p>
        </div>

        <div className="alert alert-warn" style={{ fontSize: '0.78rem' }}>
          Not affiliated with FM (Factory Mutual). Uses public-domain / synthetic demo reports only. AI outputs are unverified until approved by a human reviewer.
        </div>

        {sessionNotice && !error && <div className="alert alert-warn" role="status">{sessionNotice}</div>}
        {error && <div className="alert alert-error" role="alert">{error}</div>}

        <form onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="email">Work email</label>
            <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input id="password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </div>
          <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>

        <div style={{ marginTop: 14, fontSize: '0.75rem', color: 'var(--subtle)', lineHeight: 1.5 }}>
          Local dev seed roles (if enabled via <code>.env</code>): <code>viewer@</code>, <code>engineer@</code>, <code>reviewer@</code>, <code>admin@lossatlas.local</code>.
        </div>
      </div>
    </div>
  );
}
