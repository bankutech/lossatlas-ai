import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiProblemError, api, getToken, setToken } from './api/client';
import { CausalGraphView } from './components/CausalGraphView';
import { StatusBadge } from './components/StatusBadge';
import { AdminUsersPage } from './pages/AdminUsersPage';
import { ChecklistsPage } from './pages/ChecklistsPage';
import { ReviewQueuePage } from './pages/ReviewQueuePage';
import { SearchPage } from './pages/SearchPage';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LossAtlas AI UI & Accessibility Guardrails', () => {
  it('distinguishes VERIFIED from AI_PROPOSED_HIGH status badges explicitly', () => {
    const { rerender } = render(<StatusBadge status="VERIFIED" />);
    expect(screen.getByText('VERIFIED')).toBeInTheDocument();

    rerender(<StatusBadge status="AI_PROPOSED_HIGH" />);
    expect(screen.getByText('AI-PROPOSED · HIGH')).toBeInTheDocument();
  });

  it('supports keyboard Enter activation and ARIA labeling on CausalGraphView edges', () => {
    const onSelectEdge = vi.fn();
    render(
      <CausalGraphView
        nodes={[
          { id: 'n1', label: 'Deferred Maintenance', type: 'CONTRIBUTING_FACTOR' },
          { id: 'n2', label: 'Overpressure', type: 'FAILURE_MECHANISM' },
        ]}
        edges={[
          {
            id: 'e1',
            claim_id: 'c1',
            source: 'n1',
            target: 'n2',
            relation: 'CAUSED',
            weight: 0.7,
            status: 'AI_PROPOSED_HIGH',
          },
        ]}
        onSelectEdge={onSelectEdge}
      />,
    );

    const edgeButton = screen.getByRole('button', {
      name: /Deferred Maintenance CAUSED Overpressure/i,
    });
    expect(edgeButton).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(edgeButton, { key: 'Enter' });
    expect(onSelectEdge).toHaveBeenCalledTimes(1);
  });

  it('blocks non-reviewers on ReviewQueuePage with accessible alert', () => {
    render(<ReviewQueuePage role="VIEWER" />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Reviewer or Admin role required/i);
  });

  it('validates SearchPage empty submissions with accessible alert', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ items: [] }),
      }),
    );

    render(<SearchPage onOpenIncident={vi.fn()} />);
    await screen.findByLabelText(/Anchor Incident/i);
    fireEvent.click(screen.getByRole('button', { name: /Find Similar Incidents/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Select an anchor incident or enter a search narrative/i);
    vi.unstubAllGlobals();
  });

  it('captures RFC 9457 ProblemDetails metadata in ApiProblemError', () => {
    const err = new ApiProblemError(412, 'Concurrent modification', 'Refresh claim first', 'trace-123');
    expect(err.status).toBe(412);
    expect(err.traceId).toBe('trace-123');
    expect(err.message).toBe('Refresh claim first');
  });

  it('renders camelCase SharedMotif evidence quotes on SearchPage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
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
                agency: 'SYNTHETIC_DEMO',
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
      }),
    );

    render(<SearchPage onOpenIncident={vi.fn()} />);
    await screen.findByLabelText(/Anchor Incident/i);
    fireEvent.change(screen.getByLabelText(/Optional Narrative/i), { target: { value: 'overpressure relief' } });
    fireEvent.click(screen.getByRole('button', { name: /Find Similar Incidents/i }));

    expect(await screen.findByText(/Anchor \(p\.2\): Anchor exact quote text\./i)).toBeInTheDocument();
    expect(await screen.findByText(/Match \(p\.4\): Match exact quote text\./i)).toBeInTheDocument();
  });

  it('blocks non-admin access on AdminUsersPage and allows ChecklistsPage read-only view for VIEWER', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ items: [] }) }),
    );
    render(<AdminUsersPage role="ENGINEER" currentUserId="u1" />);
    expect(screen.getByRole('alert')).toHaveTextContent(/Admin role required/i);

    render(<ChecklistsPage role="VIEWER" />);
    expect(await screen.findByText(/No prevention checklists created yet/i)).toBeInTheDocument();
  });

  it('clears session token and fires unauthorized event on 401 API response', async () => {
    setToken('expired-jwt-token');
    const listener = vi.fn();
    window.addEventListener('lossatlas:unauthorized', listener);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: async () => ({ title: 'Unauthorized', detail: 'Session revoked.' }),
      }),
    );

    try {
      await expect(api.me()).rejects.toThrow(/Session revoked/i);
      expect(getToken()).toBeNull();
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('lossatlas:unauthorized', listener);
    }
  });
});
