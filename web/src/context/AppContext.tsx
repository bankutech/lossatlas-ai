import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { api, isAbortError } from '../api/client';
import type { InsightsSummary, SystemStatus } from '../types';

export type ToastKind = 'ok' | 'error' | 'warn' | 'info';

interface ToastItem {
  id: string;
  kind: ToastKind;
  text: string;
  actionLabel?: string;
  actionPath?: string;
}

interface AppContextValue {
  notify: (kind: ToastKind, text: string, action?: { label: string; path: string }) => void;
  announce: (text: string) => void;
  trackJob: (jobId: string, label: string) => void;
  summary: InsightsSummary | null;
  systemStatus: SystemStatus | null;
  refreshBadges: () => void;
  activeJobCount: number;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useAppContext(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useAppContext must be used inside AppProvider');
  return ctx;
}

function ToastCard({
  toast,
  onDismiss,
  onNavigate,
}: {
  toast: ToastItem;
  onDismiss: (id: string) => void;
  onNavigate?: (path: string) => void;
}) {
  const timerRef = useRef<number | null>(null);
  const remainingRef = useRef(5500);
  const startedAtRef = useRef(0);

  const scheduleClose = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => onDismiss(toast.id), remainingRef.current);
  }, [onDismiss, toast.id]);

  useEffect(() => {
    scheduleClose();
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [scheduleClose]);

  function pauseTimer() {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
      remainingRef.current = Math.max(800, remainingRef.current - (Date.now() - startedAtRef.current));
    }
  }

  const kindClass =
    toast.kind === 'error'
      ? 'toast-error'
      : toast.kind === 'warn'
        ? 'toast-warn'
        : toast.kind === 'ok'
          ? 'toast-ok'
          : '';

  return (
    <div
      className={`toast-item ${kindClass}`}
      role={toast.kind === 'error' ? 'alert' : 'status'}
      onMouseEnter={pauseTimer}
      onMouseLeave={scheduleClose}
      onFocus={pauseTimer}
      onBlur={scheduleClose}
    >
      <div>
        <div>{toast.text}</div>
        {toast.actionLabel && toast.actionPath && onNavigate && (
          <button
            type="button"
            className="btn btn-sm"
            style={{ marginTop: 6 }}
            onClick={() => {
              onNavigate(toast.actionPath!);
              onDismiss(toast.id);
            }}
          >
            {toast.actionLabel}
          </button>
        )}
      </div>
      <button
        type="button"
        className="toast-close"
        aria-label="Dismiss notification"
        onClick={() => onDismiss(toast.id)}
      >
        ×
      </button>
    </div>
  );
}

export function AppProvider({
  enabled,
  onNavigate,
  children,
}: {
  enabled: boolean;
  onNavigate?: (path: string) => void;
  children: ReactNode;
}) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [announcement, setAnnouncement] = useState('');
  const [summary, setSummary] = useState<InsightsSummary | null>(null);
  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [trackedJobs, setTrackedJobs] = useState<Record<string, string>>({});

  const announce = useCallback((text: string) => {
    setAnnouncement('');
    window.setTimeout(() => setAnnouncement(text), 40);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const notify = useCallback(
    (kind: ToastKind, text: string, action?: { label: string; path: string }) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { id, kind, text, actionLabel: action?.label, actionPath: action?.path }]);
      announce(text);
    },
    [announce],
  );

  const refreshBadges = useCallback(() => {
    if (!enabled) return;
    const controller = new AbortController();
    Promise.all([
      api.getInsights(controller.signal).then((r) => setSummary(r.summary)),
      api.getSystemStatus(controller.signal).then(setSystemStatus),
    ]).catch((err) => {
      if (!isAbortError(err)) {
        // Non-blocking background metric poll
      }
    });
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setSummary(null);
      setSystemStatus(null);
      setTrackedJobs({});
      return;
    }

    const controller = new AbortController();
    refreshBadges();

    api.listDocuments({ limit: 25 }, controller.signal)
      .then((res) => {
        const active: Record<string, string> = {};
        for (const d of res.items) {
          if (d.latestJobId && (d.latestJobStatus === 'QUEUED' || d.latestJobStatus === 'RUNNING')) {
            active[d.latestJobId] = d.title;
          }
        }
        if (Object.keys(active).length > 0) {
          setTrackedJobs((prev) => ({ ...active, ...prev }));
        }
      })
      .catch(() => undefined);

    const badgeTimer = window.setInterval(refreshBadges, 30000);
    return () => {
      controller.abort();
      window.clearInterval(badgeTimer);
    };
  }, [enabled, refreshBadges]);

  const trackJob = useCallback((jobId: string, label: string) => {
    setTrackedJobs((prev) => ({ ...prev, [jobId]: label }));
  }, []);

  const jobIds = Object.keys(trackedJobs);
  useEffect(() => {
    if (!enabled || jobIds.length === 0) return;
    const controller = new AbortController();
    let cancelled = false;
    let delayMs = 1000;
    let timer: number | null = null;

    async function poll() {
      if (cancelled) return;
      for (const jid of jobIds) {
        try {
          const job = await api.getJob(jid, controller.signal);
          const docTitle = trackedJobs[jid] || jid.slice(0, 8);
          if (job.status === 'SUCCEEDED') {
            setTrackedJobs((prev) => {
              const next = { ...prev };
              delete next[jid];
              return next;
            });
            notify(
              'ok',
              `Ingestion complete: "${docTitle}" ready for review.`,
              job.incidentId ? { label: 'Open Incident', path: `/incidents/${job.incidentId}` } : undefined,
            );
            window.dispatchEvent(new CustomEvent('lossatlas:jobs-updated', { detail: job }));
            refreshBadges();
          } else if (job.status === 'FAILED_PERMANENT') {
            setTrackedJobs((prev) => {
              const next = { ...prev };
              delete next[jid];
              return next;
            });
            notify('error', `Ingestion failed permanently for "${docTitle}" (${job.errorCode || 'ERROR'}).`, {
              label: 'Inspect Queue',
              path: '/documents',
            });
            window.dispatchEvent(new CustomEvent('lossatlas:jobs-updated', { detail: job }));
            refreshBadges();
          }
        } catch (err) {
          if (!isAbortError(err)) {
            setTrackedJobs((prev) => {
              const next = { ...prev };
              delete next[jid];
              return next;
            });
          }
        }
      }
      if (!cancelled) {
        delayMs = Math.min(2500, Math.round(delayMs * 1.4));
        timer = window.setTimeout(poll, delayMs);
      }
    }

    timer = window.setTimeout(poll, delayMs);
    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [enabled, jobIds.join(','), notify, refreshBadges, trackedJobs]);

  const value = useMemo<AppContextValue>(
    () => ({
      notify,
      announce,
      trackJob,
      summary,
      systemStatus,
      refreshBadges,
      activeJobCount: jobIds.length,
    }),
    [notify, announce, trackJob, summary, systemStatus, refreshBadges, jobIds.length],
  );

  return (
    <AppContext.Provider value={value}>
      {children}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      {typeof document !== 'undefined' &&
        toasts.length > 0 &&
        createPortal(
          <div className="toast-tray" aria-label="Notifications">
            {toasts.map((t) => (
              <ToastCard key={t.id} toast={t} onDismiss={dismissToast} onNavigate={onNavigate} />
            ))}
          </div>,
          document.body,
        )}
    </AppContext.Provider>
  );
}
