import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, ArrowLeft, RotateCcw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: ReactNode;
  title?: string;
  descriptionSuffix?: string;
  primaryActionLabel?: string;
  reloadOnPrimaryAction?: boolean;
  onRetry?: () => void;
  onExit?: () => void;
  exitLabel?: string;
  logPrefix?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

function parseDisplayError(error: unknown): string {
  const fallback = 'An unexpected error occurred.';
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
      ? error
      : error &&
        typeof error === 'object' &&
        'message' in error &&
        typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : '';
  const trimmed = raw.trim();
  if (!trimmed) return fallback;

  try {
    const parsed = JSON.parse(trimmed) as {
      error?: unknown;
      operationType?: string;
      path?: string | null;
    };
    if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
      const msg = parsed.error.trim();
      if (msg.toLowerCase().includes('quota exceeded')) {
        return 'Cloud sync quota was reached for today. Face-to-Face translation continues to work normally.';
      }
      if (msg.toLowerCase().includes('insufficient permissions')) {
        return 'Permission was denied while syncing room data. Please sign in again or rejoin your room.';
      }
      return msg;
    }
    return fallback;
  } catch {
    // Plain error message
  }
  return trimmed;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
  };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: parseDisplayError(error),
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const prefix = this.props.logPrefix ?? 'Uncaught application error:';
    console.error(prefix, error, info.componentStack);
  }

  private handlePrimaryAction = (): void => {
    if (
      (this.props.reloadOnPrimaryAction ?? true) &&
      typeof window !== 'undefined'
    ) {
      window.location.reload();
      return;
    }
    this.props.onRetry?.();
    this.setState({ hasError: false, errorMessage: '' });
  };

  private handleExit = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
    this.props.onExit?.();
  };

  render(): ReactNode {
    if (this.state.hasError) {
      const title = this.props.title ?? 'Something went wrong';
      const primaryLabel = this.props.primaryActionLabel ?? 'Reload Khuu';
      const exitLabel = this.props.exitLabel ?? 'Back to Khuu';
      const message = this.props.descriptionSuffix
        ? `${this.state.errorMessage} ${this.props.descriptionSuffix}`
        : this.state.errorMessage;

      return (
        <main className="khuu-app-shell flex items-center justify-center bg-[#F8F9FA] dark:bg-[#0B1117] text-slate-900 dark:text-slate-100 p-6">
          <div
            role="alert"
            className="max-w-md w-full rounded-2xl bg-white dark:bg-[#111923] border border-slate-200 dark:border-slate-800 shadow-sm p-6 space-y-5"
          >
            <div className="flex items-start gap-3">
              <AlertTriangle
                className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <h1 className="text-base font-semibold tracking-tight">
                  {title}
                </h1>
                <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed break-words">
                  {message}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              {this.props.onExit && (
                <button
                  type="button"
                  onClick={this.handleExit}
                  className="flex-1 inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <ArrowLeft className="w-4 h-4 shrink-0" aria-hidden="true" />
                  {exitLabel}
                </button>
              )}
              <button
                type="button"
                onClick={this.handlePrimaryAction}
                className="flex-1 inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-950 text-sm font-semibold hover:opacity-90 transition-opacity cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="w-4 h-4 shrink-0" aria-hidden="true" />
                {primaryLabel}
              </button>
            </div>
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}
