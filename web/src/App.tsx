import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { api, isAbortError, setToken } from './api/client';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PasswordChangeModal } from './components/PasswordChangeModal';
import { ReviewerGuideModal } from './components/ReviewerGuideModal';
import { SplitPaneSkeleton } from './components/Skeleton';
import { AppProvider, useAppContext } from './context/AppContext';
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

interface NavGroup {
  section: string;
  items: Array<{
    path: string;
    label: string;
    visible: boolean;
    badge?: number;
    badgeWarn?: boolean;
  }>;
}

function WorkspaceShell({
  user,
  sessionExpiryIso,
  onUserUpdated,
  onLogout,
  onLogoutAll,
}: {
  user: UserProfile;
  sessionExpiryIso: string | null;
  onUserUpdated: (u: UserProfile, exp?: string) => void;
  onLogout: () => void;
  onLogoutAll: () => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { summary, systemStatus, activeJobCount, notify } = useAppContext();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  useEffect(() => {
    setDrawerOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!drawerOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setDrawerOpen(false);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  useEffect(() => {
    if (!sessionExpiryIso) {
      setSecondsLeft(null);
      return;
    }
    const targetMs = new Date(sessionExpiryIso).getTime();
    function updateCountdown() {
      const diff = Math.floor((targetMs - Date.now()) / 1000);
      setSecondsLeft(diff);
    }
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 15000);
    return () => window.clearInterval(timer);
  }, [sessionExpiryIso]);

  async function extendSession() {
    try {
      const res = await api.refreshSession();
      setToken(res.accessToken);
      onUserUpdated(res.user, res.expiresAt);
      notify('ok', 'Session extended.');
    } catch {
      onLogout();
    }
  }

  const navGroups: NavGroup[] = [
    {
      section: 'Ingest & Monitor',
      items: [
        { path: '/', label: 'Overview', visible: true },
        {
          path: '/documents',
          label: 'Documents & Upload',
          visible: true,
          badge: (summary?.failedPermanentJobsCount ?? 0) > 0
            ? summary!.failedPermanentJobsCount
            : activeJobCount > 0
              ? activeJobCount
              : undefined,
          badgeWarn: (summary?.failedPermanentJobsCount ?? 0) > 0,
        },
      ],
    },
    {
      section: 'Investigate',
      items: [
        { path: '/search', label: 'Similar Incidents', visible: true },
        {
          path: '/insights',
          label: 'Insights & Conflicts',
          visible: true,
          badge: (summary?.openContradictionsCount ?? 0) > 0 ? summary!.openContradictionsCount : undefined,
          badgeWarn: (summary?.openContradictionsCount ?? 0) > 0,
        },
      ],
    },
    {
      section: 'Govern & Verify',
      items: [
        {
          path: '/reviews',
          label: 'Review Queue',
          visible: user.role === 'REVIEWER' || user.role === 'ADMIN',
          badge: (summary?.needsReviewClaimsCount ?? 0) > 0 ? summary!.needsReviewClaimsCount : undefined,
        },
        { path: '/checklists', label: 'Checklists', visible: true },
      ],
    },
    {
      section: 'Administration',
      items: [
        { path: '/audit', label: 'Audit Log', visible: user.role === 'ADMIN' },
        { path: '/admin', label: 'Admin Users', visible: user.role === 'ADMIN' },
      ],
    },
  ];

  const isIncidentRoute = location.pathname.startsWith('/incidents/');
  const sessionExpiringSoon = secondsLeft !== null && secondsLeft > 0 && secondsLeft <= 180;

  return (
    <>
      <a className="skip-link" href="#main-content">Skip to main content</a>

      <header className="mobile-topbar no-print">
        <span className="mobile-topbar-title">LossAtlas AI</span>
        <button
          type="button"
          className="btn btn-sm"
          aria-expanded={drawerOpen}
          aria-controls="primary-sidebar"
          onClick={() => setDrawerOpen((o) => !o)}
        >
          {drawerOpen ? 'Close Menu' : 'Menu'}
        </button>
      </header>

      {drawerOpen && (
        <button
          type="button"
          className="mobile-backdrop no-print"
          aria-label="Close navigation menu"
          onClick={() => setDrawerOpen(false)}
        />
      )}

      <div className="shell">
        <aside id="primary-sidebar" className={`sidebar no-print ${drawerOpen ? 'sidebar-open' : ''}`} aria-label="Primary navigation">
          <div className="brand">
            <strong>LossAtlas AI</strong>
            <span>Incident Intelligence KG</span>
          </div>

          {navGroups.map((grp) => {
            const visibleItems = grp.items.filter((i) => i.visible);
            if (visibleItems.length === 0) return null;
            return (
              <div key={grp.section}>
                <div className="nav-section">{grp.section}</div>
                {visibleItems.map((n) => {
                  const active = location.pathname === n.path || (isIncidentRoute && n.path === '/');
                  return (
                    <button
                      key={n.path}
                      type="button"
                      aria-current={active ? 'page' : undefined}
                      className={`nav-btn ${active ? 'active' : ''}`}
                      onClick={() => navigate(n.path)}
                    >
                      <span>{n.label}</span>
                      {n.badge !== undefined && (
                        <span className={`nav-count ${n.badgeWarn ? 'nav-count-warn' : ''}`}>
                          {n.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}

          <div className="sidebar-footer">
            <div>
              <div className="sidebar-user-name">{user.displayName}</div>
              <div className="mono">{user.role}</div>
            </div>
            <button type="button" className="btn btn-sm btn-full" onClick={() => setPwdOpen(true)}>
              Change password
            </button>
            <button type="button" className="btn btn-sm btn-full" onClick={onLogout}>
              Sign out
            </button>
            <button type="button" className="btn btn-sm btn-full" onClick={onLogoutAll}>
              Revoke all sessions
            </button>
          </div>
        </aside>

        <div className="main">
          <div className="epistemic-banner no-print" role="note">
            <span>
              <strong>Engineering Safety Notice:</strong> AI-extracted claims and causal edges are <em>unverified proposals</em> until explicitly approved by an authorized Reviewer. Always inspect source PDF citations.
            </span>
            <button type="button" className="btn btn-sm" onClick={() => setGuideOpen(true)}>
              Reviewer Guide
            </button>
          </div>

          {systemStatus && !systemStatus.aiServiceReachable && (
            <div className="system-warn-banner no-print" role="status">
              <span>
                <strong>AI Inference Service Offline:</strong> Search falls back to PostgreSQL lexical + causal-motif ranking only. Verify worker/FastAPI process health.
              </span>
            </div>
          )}

          {sessionExpiringSoon && (
            <div className="system-warn-banner no-print" role="status">
              <span>Session expires in under {Math.ceil((secondsLeft ?? 60) / 60)} min — save unsaved edits or extend session now.</span>
              <button type="button" className="btn btn-sm btn-primary" onClick={extendSession}>
                Extend Session
              </button>
            </div>
          )}

          <main id="main-content" className="content" tabIndex={-1}>
            <ErrorBoundary resetKey={location.pathname}>
              <Suspense fallback={<SplitPaneSkeleton />}>
                <Routes>
                  <Route path="/" element={<DashboardPage role={user.role} />} />
                  <Route path="/documents" element={<DocumentsPage role={user.role} />} />
                  <Route path="/incidents/:id" element={<IncidentDetailPage />} />
                  <Route path="/search" element={<SearchPage />} />
                  <Route path="/insights" element={<InsightsPage role={user.role} />} />
                  <Route path="/checklists" element={<ChecklistsPage role={user.role} />} />
                  <Route path="/reviews" element={<ReviewQueuePage role={user.role} />} />
                  <Route path="/audit" element={<AuditPage role={user.role} />} />
                  <Route path="/admin" element={<AdminUsersPage role={user.role} currentUserId={user.id} />} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </Suspense>
            </ErrorBoundary>
          </main>
        </div>
      </div>

      <ReviewerGuideModal open={guideOpen} onClose={() => setGuideOpen(false)} />
      <PasswordChangeModal
        open={pwdOpen || Boolean(user.mustChangePassword)}
        forced={Boolean(user.mustChangePassword)}
        onClose={() => setPwdOpen(false)}
        onUpdated={(u, exp) => onUserUpdated(u, exp)}
      />
    </>
  );
}

export default function App() {
  const navigate = useNavigate();
  const [user, setUser] = useState<UserProfile | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);

  const handleLogout = useCallback(() => {
    void api.logout().catch(() => undefined);
    setToken(null);
    setUser(null);
    setExpiresAt(null);
    navigate('/');
  }, [navigate]);

  const handleLogoutAll = useCallback(async () => {
    try {
      await api.logoutAll();
    } catch {
      setToken(null);
    }
    setToken(null);
    setUser(null);
    setExpiresAt(null);
    navigate('/');
  }, [navigate]);

  useEffect(() => {
    function onUnauthorized(ev: Event) {
      const detail = (ev as CustomEvent<string>).detail;
      setToken(null);
      setUser(null);
      setExpiresAt(null);
      setSessionNotice(detail || 'Your session expired or was revoked. Please sign in again.');
    }
    window.addEventListener('lossatlas:unauthorized', onUnauthorized);
    return () => window.removeEventListener('lossatlas:unauthorized', onUnauthorized);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    api.me(controller.signal)
      .then((profile) => {
        setUser(profile);
      })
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

  if (checking) {
    return (
      <div className="content">
        <div className="empty" role="status">Verifying session…</div>
      </div>
    );
  }

  return (
    <ErrorBoundary>
      <AppProvider enabled={Boolean(user)} onNavigate={(path) => navigate(path)}>
        {!user ? (
          <LoginPage
            onLogin={(u, exp) => {
              setSessionNotice(null);
              setExpiresAt(exp);
              setUser(u);
            }}
            sessionNotice={sessionNotice}
          />
        ) : (
          <WorkspaceShell
            user={user}
            sessionExpiryIso={expiresAt}
            onUserUpdated={(u, exp) => {
              setUser(u);
              if (exp) setExpiresAt(exp);
            }}
            onLogout={handleLogout}
            onLogoutAll={handleLogoutAll}
          />
        )}
      </AppProvider>
    </ErrorBoundary>
  );
}
