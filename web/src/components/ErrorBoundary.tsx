import { Component, type ErrorInfo, type ReactNode } from 'react';
import { getLastTraceId } from '../api/client';

interface State {
  hasError: boolean;
  message: string;
  copied: boolean;
}

export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, State> {
  state: State = { hasError: false, message: '', copied: false };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, message: error.message };
  }

  componentDidUpdate(prevProps: { resetKey?: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, message: '', copied: false });
    }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    return;
  }

  copyDiagnostic = async () => {
    const info = {
      timestampUtc: new Date().toISOString(),
      route: typeof window !== 'undefined' ? window.location.pathname + window.location.search : '',
      lastTraceId: getLastTraceId(),
      errorMessage: this.state.message,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(info, null, 2));
      this.setState({ copied: true });
    } catch {
      this.setState({ copied: false });
    }
  };

  render() {
    if (this.state.hasError) {
      const traceId = getLastTraceId();
      return (
        <div className="content" role="alert">
          <div className="card">
            <div className="alert alert-error">
              <div>
                <strong>Unexpected interface error:</strong> {this.state.message}
                {traceId && (
                  <div className="mono" style={{ fontSize: '0.75rem', marginTop: 4 }}>
                    Last correlation traceId: {traceId}
                  </div>
                )}
              </div>
            </div>
            <div className="page-actions">
              <button type="button" className="btn btn-primary" onClick={() => this.setState({ hasError: false, message: '' })}>
                Try Reset View
              </button>
              <button type="button" className="btn" onClick={() => { window.location.href = '/'; }}>
                Return to Overview
              </button>
              <button type="button" className="btn" onClick={this.copyDiagnostic}>
                {this.state.copied ? 'Diagnostic Copied' : 'Copy Troubleshooting Info'}
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
