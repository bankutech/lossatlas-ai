import { Suspense, lazy, useEffect, useState } from 'react';
import { api, getToken, isAbortError, setToken } from './api/client';
import { ErrorBoundary } from './components/ErrorBoundary';
import { DashboardPage } from './pages/DashboardPage';
import { LoginPage } from './pages/LoginPage';
import type { UserProfile } from './types';

const DocumentsPage = lazy(() => import('./pages/DocumentsPage').then((m) => ({ default: m.DocumentsPage })));
const IncidentDetailPage = lazy(() => import('./pages/IncidentDetailPage').then((m) => ({ default: m.IncidentDetailPage })));
const SearchPage = lazy(() => import('./pages/SearchPage').then((m) => ({ default: m.SearchPage })));
const InsightsPage = lazy(() => import('./pages/InsightsPage').then((m) => ({ default: m.InsightsPage })));
const ChecklistsPage = lazy(() => import('./pages/ChecklistsPage').then((m) => ({ default: m.ChecklistsPage })));
const ReviewQueuePage = lazy(() => import('./pages/ReviewQueuePage').then((m) => ({ default: m.ReviewQueuePage })));
const AuditPage = lazy(() => import('./pages/AuditPage').then((m) => ({ default: m.AuditPage })));
const AdminUsersPage = lazy(() => import('./pages/AdminUsersPage').then((m) => ({ default: m.AdminUsersPage })));

type Page = 'dashboard' | 'documents' | 'incident' | 'search' | 'insights' | 'checklists' | 'reviews' | 'audit' | 'admin';

export default function App() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [checking, setChecking] = useState(Boolean(getToken()));
  const [page, setPage] = useState<Page>('dashboard');
  const [selectedIncidentId, setSelectedIncidentId] = useState<string | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);

  useEffect(() => {
    function onUnauthorized(ev: Event) {
      const detail = (ev as CustomEvent<string>).detail;
      setUser(null);
      setPage('dashboard');
      setSessionNotice(detail || 'Your session expired or was revoked. Please sign in again.');
    }
    window.addEventListener('lossatlas:unauthorized', onUnauthorized);
    return () => window.removeEventListener('lossatlas:unauthorized', onUnauthorized);
  }, []);

  useEffect(() => {
    if (!getToken()) {
      setChecking(false);
      return;
    }
    const controller = new AbortController();
    api.me(controller.signal)
      .then(setUser)
      .catch((err) => {
        if (isAbortError(err)) return;
        setToken(null);
        setUser(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setChecking(false);
      });
    return () => controller.abort();
  }, []);

  if (checking) return <div className="content"><div className="empty" role="status">Verifying session…</div></div>;
  if (!user) return <LoginPage onLogin={(u) => { setSessionNotice(null); setUser(u); }} sessionNotice={sessionNotice} />;

  function openIncident(id: string) {
    setSelectedIncidentId(id);
    setPage('incident');
  }

  function logout() {
    setToken(null);
    setUser(null);
    setPage('dashboard');
  }

  async function logoutAllSessions() {
    try {
      await api.logoutAll();
    } catch {
      setToken(null);
    }
    logout();
  }

  const navItems: Array<{ id: Page; label: string; visible: boolean }> = [
    { id: 'dashboard', label: 'Overview', visible: true },
    { id: 'documents', label: 'Documents & Upload', visible: true },
    { id: 'search', label: 'Similar Incidents', visible: true },
    { id: 'insights', label: 'Insights & Conflicts', visible: true },
    { id: 'checklists', label: 'Checklists', visible: true },
    { id: 'reviews', label: 'Review Queue', visible: user.role === 'REVIEWER' || user.role === 'ADMIN' },
    { id: 'audit', label: 'Audit Log', visible: user.role === 'ADMIN' },
    { id: 'admin', label: 'Admin Users', visible: user.role === 'ADMIN' },
  ];

  return (
    <ErrorBoundary>
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <div className="shell">
        <aside className="sidebar" aria-label="Primary navigation">
          <div className="brand">
            <strong>LossAtlas AI</strong>
            <span>Incident Intelligence KG</span>
          </div>
          {navItems
            .filter((n) => n.visible)
            .map((n) => {
              const active = page === n.id || (page === 'incident' && n.id === 'dashboard');
              return (
                <button
                  key={n.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  className={`nav-btn ${active ? 'active' : ''}`}
                  onClick={() => setPage(n.id)}
                >
                  {n.label}
                </button>
              );
            })}

          <div className="sidebar-footer">
            <div>
              <div style={{ color: '#fff', fontWeight: 600 }}>{user.displayName}</div>
              <div className="mono">{user.role}</div>
            </div>
            <button type="button" className="btn btn-sm" style={{ width: '100%' }} onClick={logout}>
              Sign out
            </button>
            <button type="button" className="btn btn-sm" style={{ width: '100%' }} onClick={logoutAllSessions}>
              Revoke all sessions
            </button>
          </div>
        </aside>

        <div className="main">
          <div className="epistemic-banner" role="note">
            <span>
              <strong>Engineering Safety Notice:</strong> AI-extracted claims and causal edges are <em>unverified proposals</em> until explicitly approved by an authorized Reviewer. Always inspect source PDF citations.
            </span>
          </div>
          <main id="main-content" className="content" tabIndex={-1}>
            <Suspense fallback={<div className="empty" role="status">Loading workspace module…</div>}>
              {page === 'dashboard' && <DashboardPage onOpenIncident={openIncident} onNavigate={(p) => setPage(p as Page)} />}
              {page === 'documents' && <DocumentsPage role={user.role} />}
              {page === 'incident' && selectedIncidentId && (
                <IncidentDetailPage incidentId={selectedIncidentId} onBack={() => setPage('dashboard')} />
              )}
              {page === 'search' && <SearchPage onOpenIncident={openIncident} />}
              {page === 'insights' && <InsightsPage role={user.role} />}
              {page === 'checklists' && <ChecklistsPage role={user.role} />}
              {page === 'reviews' && <ReviewQueuePage role={user.role} />}
              {page === 'audit' && <AuditPage role={user.role} />}
              {page === 'admin' && <AdminUsersPage role={user.role} currentUserId={user.id} />}
            </Suspense>
          </main>
        </div>
      </div>
    </ErrorBoundary>
  );
}
