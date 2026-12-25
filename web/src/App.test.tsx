import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiProblemError, api, clearPdfCache, getToken, setToken } from './api/client';
import { CausalGraphView } from './components/CausalGraphView';
import { StatusBadge } from './components/StatusBadge';
import { AppProvider } from './context/AppContext';
import { AdminUsersPage } from './pages/AdminUsersPage';
import { ChecklistsPage } from './pages/ChecklistsPage';
import { DocumentsPage } from './pages/DocumentsPage';
import { InsightsPage } from './pages/InsightsPage';
import { LoginPage } from './pages/LoginPage';
import { ReviewQueuePage } from './pages/ReviewQueuePage';
import { SearchPage } from './pages/SearchPage';

function renderWithProviders(ui: React.ReactElement, route = '/') {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <AppProvider enabled={false}>{ui}</AppProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearPdfCache();
  setToken(null);
  document.cookie = 'lossatlas_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
});

describe('LossAtlas AI UI, Contract Parity & Accessibility Guardrails', () => {
  it('distinguishes VERIFIED, AI_PROPOSED_HIGH, QUEUED, RUNNING, and OPEN badges cleanly', () => {
    const { rerender } = render(<StatusBadge status="VERIFIED" />);
    expect(screen.getByText('VERIFIED')).toBeInTheDocument();

    rerender(<StatusBadge status="AI_PROPOSED_HIGH" />);
    expect(screen.getByText('AI-PROPOSED · HIGH')).toBeInTheDocument();

    rerender(<StatusBadge status="QUEUED" />);
    expect(screen.getByText('QUEUED')).toBeInTheDocument();
    expect(screen.getByText('QUEUED').closest('.badge')).toHaveClass('badge-queued');

    rerender(<StatusBadge status="OPEN" />);
    expect(screen.getByText('OPEN CONFLICT')).toBeInTheDocument();
    expect(screen.getByText('OPEN CONFLICT').closest('.badge')).toHaveClass('badge-open');
  });

  it('supports keyboard arrow roving, Enter activation, and Accessible Edge Table toggle on CausalGraphView', () => {
    const onSelectEdge = vi.fn();
    render(
      <CausalGraphView
        nodes={[
          { id: 'n1', label: 'Deferred Maintenance', type: 'CONTRIBUTING_FACTOR' },
          { id: 'n2', label: 'Overpressure', type: 'FAILURE_MECHANISM' },
          { id: 'n3', label: 'Vessel Rupture', type: 'FAILURE_MECHANISM' },
        ]}
        edges={[
          {
            id: 'e1',
            claimId: 'c1',
            source: 'n1',
            target: 'n2',
            relation: 'CAUSED',
            weight: 0.7,
            status: 'AI_PROPOSED_HIGH',
          },
          {
            id: 'e2',
            claimId: 'c2',
            source: 'n2',
            target: 'n3',
            relation: 'TRIGGERED',
            weight: 1.0,
            status: 'VERIFIED',
          },
        ]}
        onSelectEdge={onSelectEdge}
      />,
    );

    const edgeButtons = screen.getAllByRole('button', { name: /Deferred Maintenance CAUSED|Overpressure TRIGGERED/i });
    edgeButtons[0].focus();
    fireEvent.keyDown(edgeButtons[0], { key: 'ArrowRight' });
    expect(document.activeElement).toBe(edgeButtons[1]);
    fireEvent.keyDown(edgeButtons[1], { key: 'Enter' });
    expect(onSelectEdge).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Accessible Edge Table/i }));
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Select Claim/i }).length).toBeGreaterThan(0);
  });

  it('does not prefill dev credentials on LoginPage unless enabled and toggles password visibility', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          authMode: 'Local',
          localEnabled: true,
          entraEnabled: false,
          showDevSeedHint: false,
          maxUploadBytes: 52428800,
          maxPdfPages: 250,
          validAgencies: ['CSB'],
          validStages: ['FINAL'],
        }),
      }),
    );

    renderWithProviders(<LoginPage onLogin={vi.fn()} />);
    const emailInput = await screen.findByLabelText(/Work email/i);
    expect(emailInput).toHaveValue('');
    expect(screen.queryByText(/SEED_DEMO_USERS/i)).not.toBeInTheDocument();

    const pwdInput = screen.getByLabelText(/^Password$/i);
    expect(pwdInput).toHaveAttribute('type', 'password');
    fireEvent.click(screen.getByRole('button', { name: /Show password/i }));
    expect(pwdInput).toHaveAttribute('type', 'text');
  });

  it('exposes Claim A Wins (RESOLVED_A_WINS) and PDF deep-links on InsightsPage', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/insights/patterns')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ patterns: [], summary: {} }) });
      }
      if (url.includes('/contradictions/') && url.includes('/resolve')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 'ct-1', resolutionStatus: 'RESOLVED_A_WINS', rowVersion: 2 }) });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: 'ct-1',
              conflictType: 'NUMERIC_MISMATCH',
              severity: 'HIGH',
              resolutionStatus: 'OPEN',
              rowVersion: 1,
              createdAt: '2026-01-01T00:00:00Z',
              claimAId: 'ca1',
              claimAIncidentId: 'inc1',
              aSubject: 'Relief Valve',
              aPredicate: 'MEASURED_QUANTITY',
              aObject: '150 psi',
              aPolarity: 'AFFIRMED',
              aPage: 3,
              aQuote: 'Set pressure measured at 150 psi.',
              aIncident: 'Prelim Report',
              claimBId: 'cb1',
              claimBIncidentId: 'inc1',
              bSubject: 'Relief Valve',
              bPredicate: 'MEASURED_QUANTITY',
              bObject: '300 psi',
              bPolarity: 'AFFIRMED',
              bPage: 8,
              bQuote: 'Set pressure reported at 300 psi.',
              bIncident: 'Final Report',
            },
          ],
        }),
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithProviders(<InsightsPage role="REVIEWER" />);
    expect(await screen.findByRole('button', { name: /Inspect Claim A in PDF/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Claim A Wins/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Claim B Wins/i })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Resolution rationale/i), { target: { value: 'Claim A matches hydrotest sheet.' } });
    fireEvent.click(screen.getByRole('button', { name: /Claim A Wins/i }));

    await waitFor(() => {
      const resolveCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('/resolve'));
      expect(resolveCall).toBeTruthy();
      expect(String(resolveCall![1].body)).toContain('RESOLVED_A_WINS');
    });
  });

  it('includes EPA_RMP and ARIA agencies and handles Retry errors gracefully on DocumentsPage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/auth/config')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              validAgencies: ['SYNTHETIC_DEMO', 'CSB', 'NTSB', 'OSHA', 'PHMSA', 'EPA_RMP', 'ARIA', 'OTHER'],
              validStages: ['FINAL'],
            }),
          });
        }
        if (url.includes('/retry')) {
          return Promise.resolve({
            ok: false,
            status: 409,
            statusText: 'Conflict',
            json: async () => ({ title: 'Retry blocked', detail: 'Worker already locked job.' }),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              {
                id: 'doc-1',
                sourceAgency: 'ARIA',
                title: 'Failed Boiler Report',
                licenseTag: 'PUBLIC',
                createdAt: '2026-01-01T00:00:00Z',
                versionCount: 1,
                latestJobId: 'job-fail-1',
                latestJobStatus: 'FAILED_PERMANENT',
                latestJobError: 'PDF_ENCRYPTED',
              },
            ],
            nextCursor: null,
          }),
        });
      }),
    );

    renderWithProviders(<DocumentsPage role="ENGINEER" />);
    const agencySelect = await screen.findByLabelText(/Source Agency/i);
    expect(Array.from((agencySelect as HTMLSelectElement).options).map((o) => o.value)).toEqual(
      expect.arrayContaining(['EPA_RMP', 'ARIA']),
    );

    const retryBtn = await screen.findByRole('button', { name: /^Retry$/i });
    fireEvent.click(retryBtn);
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /Worker already locked job/i.test(a.textContent || ''))).toBe(true);
  });

  it('blocks non-reviewers on ReviewQueuePage and validates SearchPage camelCase SharedMotif + filters', async () => {
    renderWithProviders(<ReviewQueuePage role="VIEWER" />);
    expect(screen.getByRole('alert')).toHaveTextContent(/Reviewer or Admin role required/i);

    const searchFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/incidents')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ items: [] }) });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          queryMode: 'HYBRID_CAUSAL_RRF',
          epistemicNotice: 'Test notice',
          latencyMs: 12,
          embedderModel: 'lexical-hash-fallback-384',
          results: [
            {
              incidentId: 'inc-2',
              title: 'Reactor Incident',
              agency: 'EPA_RMP',
              industryNaics: '325199',
              verificationStatus: 'VERIFIED',
              fusedRrfScore: 0.032,
              sharedFailedBarriers: [],
              sharedCausalMotifs: [
                {
                  motif: 'Deferred Maintenance --CAUSED--> Overpressure',
                  queryClaimId: 'c1',
                  queryCitation: { claimId: 'c1', documentVersionId: 'dv1', pageNo: 2, quoteVerbatim: 'Anchor exact quote text.' },
                  matchClaimId: 'c2',
                  matchCitation: { claimId: 'c2', documentVersionId: 'dv2', pageNo: 4, quoteVerbatim: 'Match exact quote text.' },
                },
              ],
              keyDifferences: [],
            },
          ],
        }),
      });
    });
    vi.stubGlobal('fetch', searchFetch);

    renderWithProviders(<SearchPage />);
    await screen.findByLabelText(/Anchor Incident/i);
    fireEvent.change(screen.getByLabelText(/Optional Narrative/i), { target: { value: 'overpressure relief' } });
    fireEvent.change(screen.getByLabelText(/Incident Date From/i), { target: { value: '2020-01-01' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'ARIA' }));
    fireEvent.click(screen.getByRole('button', { name: /Find Similar Incidents/i }));

    expect(await screen.findByText(/Anchor \(p\.2\): Anchor exact quote text\./i)).toBeInTheDocument();
    expect(await screen.findByText(/Match \(p\.4\): Match exact quote text\./i)).toBeInTheDocument();

    const searchCall = searchFetch.mock.calls.find((c) => String(c[0]).includes('/search/similar'));
    expect(searchCall).toBeTruthy();
    const sent = JSON.parse(String(searchCall![1].body));
    expect(sent.filters.dateFrom).toBe('2020-01-01');
    expect(sent.filters.agencies).toEqual(['ARIA']);
  });

  it('blocks non-admin on AdminUsersPage and renders ChecklistsPage safely for VIEWER', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ items: [] }) }),
    );
    renderWithProviders(<AdminUsersPage role="ENGINEER" currentUserId="u1" />);
    expect(screen.getByRole('alert')).toHaveTextContent(/Admin role required/i);

    renderWithProviders(<ChecklistsPage role="VIEWER" />);
    expect(await screen.findByText(/No prevention checklists created yet/i)).toBeInTheDocument();
  });

  it('sends CSRF token header on mutations and clears session on 401', async () => {
    const err = new ApiProblemError(412, 'Concurrent modification', 'Refresh claim first', 'trace-123');
    expect(err.traceId).toBe('trace-123');

    document.cookie = 'lossatlas_csrf=test-csrf-val-99; path=/';
    setToken('expired-jwt-token');
    const listener = vi.fn();
    window.addEventListener('lossatlas:unauthorized', listener);
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ title: 'Unauthorized', detail: 'Session revoked.' }),
    });
    vi.stubGlobal('fetch', mockFetch);

    try {
      await expect(api.logoutAll()).rejects.toThrow(/Session revoked/i);
      const sentHeaders = mockFetch.mock.calls[0][1].headers as Headers;
      expect(sentHeaders.get('X-CSRF-Token')).toBe('test-csrf-val-99');
      expect(getToken()).toBeNull();
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('lossatlas:unauthorized', listener);
    }
  });
});
