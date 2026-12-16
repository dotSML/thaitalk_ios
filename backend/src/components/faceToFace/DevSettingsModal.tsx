import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  RefreshCw,
  RotateCcw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import {
  DEV_SETTING_SECTIONS,
  DEV_SETTING_SPECS,
  SERVER_SLOT_ROTATE_KEYS,
  countModifiedDevSettings,
  exportDevSettingsJson,
  parseImportedDevSettingsJson,
  resolveClientDevConfig,
  resolveServerDevConfig,
  type ClientDevConfig,
  type DevSettingApplyMode,
  type DevSettingSectionId,
  type DevSettingSpec,
  type DevSettingsState,
  type ServerDevConfig,
} from '../../utils/devSettings';
import { ModalOverlay } from '../ui';

export interface DevSettingsModalProps {
  open: boolean;
  onClose: () => void;
  devSettings: DevSettingsState;
  onChangeClientSetting: <K extends keyof ClientDevConfig>(
    key: K,
    value: ClientDevConfig[K]
  ) => void;
  onResetClientSetting: (key: keyof ClientDevConfig) => void;
  onChangeServerSetting: <K extends keyof ServerDevConfig>(
    key: K,
    value: ServerDevConfig[K]
  ) => void;
  onResetServerSetting: (key: keyof ServerDevConfig) => void;
  onResetAll: () => void;
  onImportSettings: (
    client: Partial<ClientDevConfig>,
    server: Partial<ServerDevConfig>
  ) => void;
  onToggleHud: () => void;
  isLiveActive: boolean;
  clientPendingRestartKeys: string[];
  serverPendingRestartKeys: string[];
  onRestartLiveSession: () => void;
  serverDevConfigDisabled: boolean;
}

const DEFAULT_EXPANDED_SECTIONS: ReadonlySet<DevSettingSectionId> = new Set([
  'capture-gate',
  'server-asr',
]);

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function getApplyModeBadge(spec: DevSettingSpec): {
  label: string;
  className: string;
} {
  if (spec.scope === 'server' && SERVER_SLOT_ROTATE_KEYS.has(spec.key)) {
    return {
      label: 'Slot rotate',
      className:
        'bg-indigo-100/90 text-indigo-800 border-indigo-200/80 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800/70',
    };
  }
  const mode: DevSettingApplyMode = spec.applyMode;
  switch (mode) {
    case 'live':
      return {
        label: 'Live',
        className:
          'bg-emerald-100/90 text-emerald-800 border-emerald-200/80 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70',
      };
    case 'stt-recycle':
      return {
        label: 'STT recycle',
        className:
          'bg-sky-100/90 text-sky-800 border-sky-200/80 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800/70',
      };
    case 'next-start':
      return {
        label: 'Next start',
        className:
          'bg-amber-100/90 text-amber-800 border-amber-200/80 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70',
      };
  }
}

function formatDefaultValue(spec: DevSettingSpec): string {
  const val = spec.defaultValue;
  if (val === null) return 'Auto';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') {
    return spec.unit ? `${val}${spec.unit}` : String(val);
  }
  return String(val);
}

interface NumberKnobControlProps {
  specKey: string;
  value: number;
  min: number;
  max: number;
  step: number;
  integer: boolean;
  unit?: string;
  disabled: boolean;
  ariaLabel: string;
  onChange: (next: number) => void;
}

const NumberKnobControl: React.FC<NumberKnobControlProps> = ({
  specKey,
  value,
  min,
  max,
  step,
  integer,
  unit,
  disabled,
  ariaLabel,
  onChange,
}) => {
  const [draft, setDraft] = useState<string>(() => String(value));
  const [isFocused, setIsFocused] = useState(false);

  useEffect(() => {
    if (!isFocused) {
      setDraft(String(value));
    }
  }, [value, isFocused]);

  const commitDraft = (raw: string) => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const clamped = Math.max(min, Math.min(max, parsed));
    const normalized = integer
      ? Math.round(clamped)
      : Math.round(clamped * 10_000) / 10_000;
    onChange(normalized);
    setDraft(String(normalized));
  };

  return (
    <div className="flex items-center gap-2.5 pt-1">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        data-testid={`dev-slider-${specKey}`}
        onChange={(e) => {
          const parsed = Number(e.target.value);
          if (Number.isFinite(parsed)) {
            onChange(parsed);
            setDraft(String(parsed));
          }
        }}
        className="flex-1 min-w-0 h-1.5 accent-violet-600 dark:accent-violet-400 cursor-pointer disabled:cursor-not-allowed"
      />
      <div className="inline-flex items-center gap-1 shrink-0">
        <input
          type="number"
          min={min}
          max={max}
          step={step}
          value={draft}
          disabled={disabled}
          aria-label={`${ariaLabel} numeric value`}
          data-testid={`dev-input-${specKey}`}
          onFocus={() => setIsFocused(true)}
          onBlur={() => {
            setIsFocused(false);
            commitDraft(draft);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commitDraft(draft);
            }
          }}
          onChange={(e) => {
            const raw = e.target.value;
            setDraft(raw);
            if (raw.trim() === '' || raw === '-' || raw.endsWith('.')) return;
            const parsed = Number(raw);
            if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
              const normalized = integer
                ? Math.round(parsed)
                : Math.round(parsed * 10_000) / 10_000;
              onChange(normalized);
            }
          }}
          className="w-20 min-h-[30px] px-2 rounded-lg bg-slate-50 dark:bg-[#0B1117] border border-slate-200 dark:border-slate-700 font-mono text-xs text-right text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500 disabled:opacity-50"
        />
        {unit && (
          <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400 min-w-[20px]">
            {unit}
          </span>
        )}
      </div>
    </div>
  );
};

export const DevSettingsModal: React.FC<DevSettingsModalProps> = ({
  open,
  onClose,
  devSettings,
  onChangeClientSetting,
  onResetClientSetting,
  onChangeServerSetting,
  onResetServerSetting,
  onResetAll,
  onImportSettings,
  onToggleHud,
  isLiveActive,
  clientPendingRestartKeys,
  serverPendingRestartKeys,
  onRestartLiveSession,
  serverDevConfigDisabled,
}) => {
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [modifiedOnly, setModifiedOnly] = useState(false);
  const [expandedSections, setExpandedSections] = useState<
    Set<DevSettingSectionId>
  >(() => new Set(DEFAULT_EXPANDED_SECTIONS));
  const [copiedJson, setCopiedJson] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importDraft, setImportDraft] = useState('');
  const [importFeedback, setImportFeedback] = useState<{
    tone: 'ok' | 'error';
    message: string;
  } | null>(null);
  const [confirmResetAll, setConfirmResetAll] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 768px)');
    const sync = () => setIsDesktop(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (!confirmResetAll) return;
    const timer = window.setTimeout(() => setConfirmResetAll(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmResetAll]);

  useEffect(() => {
    if (!copiedJson) return;
    const timer = window.setTimeout(() => setCopiedJson(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedJson]);

  useEffect(() => {
    if (!open) {
      setConfirmResetAll(false);
      setImportFeedback(null);
    }
  }, [open]);

  const modifiedCount = useMemo(
    () => countModifiedDevSettings(devSettings),
    [devSettings]
  );

  const pendingRestartKeys = useMemo(() => {
    const seen = new Set<string>();
    const combined: string[] = [];
    for (const key of [
      ...clientPendingRestartKeys,
      ...serverPendingRestartKeys,
    ]) {
      if (!seen.has(key)) {
        seen.add(key);
        combined.push(key);
      }
    }
    return combined;
  }, [clientPendingRestartKeys, serverPendingRestartKeys]);

  const resolvedClientConfig = useMemo(
    () => resolveClientDevConfig(devSettings.client),
    [devSettings.client]
  );
  const resolvedServerConfig = useMemo(
    () => resolveServerDevConfig(devSettings.server),
    [devSettings.server]
  );

  const isSpecModified = (spec: DevSettingSpec): boolean => {
    if (spec.scope === 'client') {
      return Object.prototype.hasOwnProperty.call(devSettings.client, spec.key);
    }
    return Object.prototype.hasOwnProperty.call(devSettings.server, spec.key);
  };

  const getSpecCurrentValue = (
    spec: DevSettingSpec
  ): boolean | number | string | null => {
    if (spec.scope === 'client') {
      return resolvedClientConfig[spec.key];
    }
    return resolvedServerConfig[spec.key];
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isFiltering = normalizedQuery.length > 0 || modifiedOnly;

  const sectionsWithSpecs = useMemo(() => {
    return DEV_SETTING_SECTIONS.map((section) => {
      const allSpecs = DEV_SETTING_SPECS.filter(
        (spec) => spec.section === section.id
      );
      const sectionModifiedCount = allSpecs.reduce(
        (acc, spec) =>
          acc +
          (spec.scope === 'client'
            ? Object.prototype.hasOwnProperty.call(devSettings.client, spec.key)
              ? 1
              : 0
            : Object.prototype.hasOwnProperty.call(devSettings.server, spec.key)
            ? 1
            : 0),
        0
      );
      const visibleSpecs = allSpecs.filter((spec) => {
        if (modifiedOnly) {
          const modified =
            spec.scope === 'client'
              ? Object.prototype.hasOwnProperty.call(
                  devSettings.client,
                  spec.key
                )
              : Object.prototype.hasOwnProperty.call(
                  devSettings.server,
                  spec.key
                );
          if (!modified) return false;
        }
        if (normalizedQuery.length > 0) {
          const haystack = `${spec.label} ${spec.constantName} ${spec.key} ${spec.description}`.toLowerCase();
          if (!haystack.includes(normalizedQuery)) return false;
        }
        return true;
      });
      return {
        section,
        sectionModifiedCount,
        visibleSpecs,
      };
    });
  }, [devSettings.client, devSettings.server, modifiedOnly, normalizedQuery]);

  const totalMatchingSpecs = sectionsWithSpecs.reduce(
    (sum, item) => sum + item.visibleSpecs.length,
    0
  );

  const toggleSection = (sectionId: DevSettingSectionId) => {
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      return next;
    });
  };

  const handleCopyJson = async () => {
    const json = exportDevSettingsJson(devSettings);
    const ok = await copyTextToClipboard(json);
    if (ok) {
      setCopiedJson(true);
    }
  };

  const handleApplyImport = () => {
    const result = parseImportedDevSettingsJson(importDraft);
    if (!result.ok) {
      setImportFeedback({ tone: 'error', message: result.error });
      return;
    }
    onImportSettings(result.client, result.server);
    const ignoredSuffix =
      result.ignoredKeys.length > 0
        ? ` (ignored ${result.ignoredKeys.length}: ${result.ignoredKeys
            .slice(0, 3)
            .join(', ')}${result.ignoredKeys.length > 3 ? '…' : ''})`
        : '';
    setImportFeedback({
      tone: 'ok',
      message: `Applied ${result.appliedCount} override${
        result.appliedCount === 1 ? '' : 's'
      }${ignoredSuffix}`,
    });
    setImportOpen(false);
    setImportDraft('');
  };

  const handleResetAllClick = () => {
    if (modifiedCount === 0) return;
    if (!confirmResetAll) {
      setConfirmResetAll(true);
      return;
    }
    setConfirmResetAll(false);
    onResetAll();
  };

  const handleUpdateSpecValue = (
    spec: DevSettingSpec,
    nextVal: boolean | number | string | null
  ) => {
    if (spec.scope === 'client') {
      onChangeClientSetting(
        spec.key,
        nextVal as ClientDevConfig[typeof spec.key]
      );
    } else {
      onChangeServerSetting(
        spec.key,
        nextVal as ServerDevConfig[typeof spec.key]
      );
    }
  };

  const handleResetSpec = (spec: DevSettingSpec) => {
    if (spec.scope === 'client') {
      onResetClientSetting(spec.key);
    } else {
      onResetServerSetting(spec.key);
    }
  };

  return (
    <ModalOverlay
      open={open}
      onClose={onClose}
      variant={isDesktop ? 'drawer-right' : 'sheet'}
      portal
      ariaLabel="Developer Settings"
      testId="dev-settings-modal"
      panelTestId="dev-settings-modal-panel"
      panelClassName={
        isDesktop
          ? 'max-w-lg flex flex-col overflow-hidden'
          : 'max-w-lg max-h-[calc(var(--khuu-app-height,100dvh)*0.92)] flex flex-col overflow-hidden'
      }
    >
      <div
        lang="en"
        className="flex flex-col h-full min-h-0 text-slate-900 dark:text-slate-100"
      >
        {/* Sticky Header & Toolbar */}
        <div className="shrink-0 z-10 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-[#111923]/95 backdrop-blur-xs px-4 py-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span
                aria-hidden="true"
                className="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-slate-900 text-emerald-400 dark:bg-slate-800 dark:text-emerald-300 shrink-0"
              >
                <Terminal className="w-4 h-4" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                    Developer Settings
                  </h2>
                  <span
                    data-testid="dev-modified-count"
                    className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                      modifiedCount > 0
                        ? 'bg-violet-100 dark:bg-violet-950/60 text-violet-800 dark:text-violet-200 border-violet-200 dark:border-violet-800'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    Modified ({modifiedCount})
                  </span>
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              data-testid="dev-settings-close-btn"
              className="min-h-[36px] px-3.5 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-100 transition-colors cursor-pointer shrink-0"
            >
              Done
            </button>
          </div>

          {/* Search input */}
          <div className="relative">
            <Search
              className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search knob, constant, or description…"
              aria-label="Search developer settings"
              data-testid="dev-search-input"
              className="w-full min-h-[36px] pl-8 pr-8 rounded-xl bg-slate-50 dark:bg-[#0B1117] border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-violet-500"
            />
            {searchQuery.length > 0 && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Action toolbar */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={modifiedOnly}
              onClick={() => setModifiedOnly((prev) => !prev)}
              data-testid="dev-filter-modified"
              className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
                modifiedOnly
                  ? 'bg-violet-600 text-white border-violet-600 dark:bg-violet-500 dark:border-violet-500'
                  : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              Modified only
            </button>

            <button
              type="button"
              onClick={() => void handleCopyJson()}
              data-testid="dev-copy-json-btn"
              className="min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 transition-colors cursor-pointer"
            >
              {copiedJson ? (
                <>
                  <Check
                    className="w-3 h-3 text-emerald-600 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                  <span>Copied!</span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3" aria-hidden="true" />
                  <span>Copy JSON</span>
                </>
              )}
            </button>

            <button
              type="button"
              aria-expanded={importOpen}
              onClick={() => {
                setImportOpen((prev) => !prev);
                setImportFeedback(null);
              }}
              data-testid="dev-import-json-btn"
              className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold border inline-flex items-center gap-1 transition-colors cursor-pointer ${
                importOpen
                  ? 'bg-slate-800 text-white border-slate-800 dark:bg-slate-200 dark:text-slate-950 dark:border-slate-200'
                  : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Download className="w-3 h-3" aria-hidden="true" />
              <span>Import JSON</span>
            </button>

            <button
              type="button"
              disabled={modifiedCount === 0}
              onClick={handleResetAllClick}
              data-testid="dev-reset-all-btn"
              className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold border inline-flex items-center gap-1 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                confirmResetAll
                  ? 'bg-rose-600 text-white border-rose-600 hover:bg-rose-700'
                  : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-300 dark:hover:border-rose-800'
              }`}
            >
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              <span>{confirmResetAll ? 'Tap again to reset' : 'Reset All'}</span>
            </button>

            <button
              type="button"
              role="switch"
              aria-checked={devSettings.showHud}
              onClick={onToggleHud}
              data-testid="dev-toolbar-hud-toggle"
              className={`ml-auto min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold border inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                devSettings.showHud
                  ? 'bg-emerald-600 text-white border-emerald-600 dark:bg-emerald-500 dark:text-slate-950 dark:border-emerald-500'
                  : 'bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <span
                aria-hidden="true"
                className={`w-1.5 h-1.5 rounded-full ${
                  devSettings.showHud
                    ? 'bg-white dark:bg-slate-950'
                    : 'bg-slate-400'
                }`}
              />
              <span>HUD</span>
            </button>
          </div>

          {/* Inline Import JSON Drawer */}
          {importOpen && (
            <div
              data-testid="dev-import-panel"
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1117] p-2.5 space-y-2"
            >
              <textarea
                rows={4}
                value={importDraft}
                onChange={(e) => setImportDraft(e.target.value)}
                placeholder='Paste exported JSON, e.g. {"version":1,"client":{},"server":{"maxEndpointDelayMs":1200}}'
                aria-label="Import developer settings JSON"
                data-testid="dev-import-textarea"
                className="w-full p-2 rounded-lg bg-white dark:bg-[#111923] border border-slate-200 dark:border-slate-700 font-mono text-[11px] text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setImportOpen(false);
                    setImportDraft('');
                    setImportFeedback(null);
                  }}
                  className="min-h-[30px] px-2.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleApplyImport}
                  data-testid="dev-import-apply-btn"
                  className="min-h-[30px] px-3 rounded-lg text-xs font-semibold bg-violet-600 hover:bg-violet-700 text-white cursor-pointer"
                >
                  Apply
                </button>
              </div>
            </div>
          )}

          {importFeedback && (
            <div
              role="status"
              data-testid="dev-import-feedback"
              className={`rounded-xl px-2.5 py-1.5 text-[11px] font-medium border ${
                importFeedback.tone === 'error'
                  ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 border-rose-200 dark:border-rose-800'
                  : 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800'
              }`}
            >
              {importFeedback.message}
            </div>
          )}

          {/* Sticky Restart Live Banner */}
          {isLiveActive && pendingRestartKeys.length > 0 && (
            <div
              role="status"
              data-testid="dev-restart-banner"
              className="flex items-center justify-between gap-2 rounded-xl border border-amber-300 dark:border-amber-700/80 bg-amber-50 dark:bg-amber-950/50 px-3 py-2 text-xs text-amber-950 dark:text-amber-200"
            >
              <div className="min-w-0">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle
                    className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0"
                    aria-hidden="true"
                  />
                  <span>Restart Live to apply session-start knobs</span>
                </div>
                <p className="mt-0.5 font-mono text-[10px] text-amber-800/90 dark:text-amber-300/90 truncate">
                  {pendingRestartKeys.join(', ')}
                </p>
              </div>
              <button
                type="button"
                onClick={onRestartLiveSession}
                data-testid="dev-restart-live-btn"
                className="min-h-[32px] px-2.5 rounded-lg text-xs font-bold bg-amber-600 hover:bg-amber-700 text-white inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" aria-hidden="true" />
                <span>Restart Live</span>
              </button>
            </div>
          )}
        </div>

        {/* Scrollable Accordion Sections */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 pb-[max(1.5rem,env(safe-area-inset-bottom,0px))] space-y-2.5">
          {totalMatchingSpecs === 0 ? (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 p-6 text-center space-y-2">
              <p className="text-xs font-medium text-slate-600 dark:text-slate-400">
                {modifiedOnly && modifiedCount === 0
                  ? 'No overrides modified yet.'
                  : 'No developer knobs match your current filter.'}
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setModifiedOnly(false);
                }}
                className="min-h-[32px] px-3 rounded-lg text-xs font-semibold bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-300 dark:hover:bg-slate-700 cursor-pointer"
              >
                Clear filters
              </button>
            </div>
          ) : (
            sectionsWithSpecs.map(
              ({ section, sectionModifiedCount, visibleSpecs }) => {
                if (isFiltering && visibleSpecs.length === 0) {
                  return null;
                }
                const isExpanded =
                  isFiltering || expandedSections.has(section.id);
                const isServerSectionDisabled =
                  section.scope === 'server' && serverDevConfigDisabled;

                return (
                  <section
                    key={section.id}
                    data-testid={`dev-section-${section.id}`}
                    className="rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/35 overflow-hidden"
                  >
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => toggleSection(section.id)}
                      data-testid={`dev-section-toggle-${section.id}`}
                      className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-100/70 dark:hover:bg-slate-800/50 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {isExpanded ? (
                          <ChevronDown
                            className="w-4 h-4 text-slate-500 shrink-0"
                            aria-hidden="true"
                          />
                        ) : (
                          <ChevronRight
                            className="w-4 h-4 text-slate-500 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                              {section.title}
                            </span>
                            <span className="px-1.5 py-px rounded text-[9px] font-semibold uppercase tracking-wide bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                              {section.scope}
                            </span>
                            {sectionModifiedCount > 0 && (
                              <span className="px-1.5 py-px rounded-full text-[10px] font-semibold bg-violet-100 dark:bg-violet-950/70 text-violet-800 dark:text-violet-300">
                                {sectionModifiedCount} modified
                              </span>
                            )}
                            {isServerSectionDisabled && (
                              <span className="px-1.5 py-px rounded-full text-[10px] font-semibold bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300">
                                Server disabled
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <span className="text-[11px] font-mono text-slate-400 shrink-0">
                        {visibleSpecs.length}
                      </span>
                    </button>

                    {isExpanded && (
                      <div className="border-t border-slate-200/80 dark:border-slate-800/80 divide-y divide-slate-200/70 dark:divide-slate-800/70 bg-white dark:bg-[#111923]">
                        {isServerSectionDisabled && (
                          <div className="px-3 py-2 text-[11px] bg-amber-50/80 dark:bg-amber-950/35 text-amber-900 dark:text-amber-200">
                            Server overrides are disabled by{' '}
                            <code className="font-mono">
                              DISABLE_CLIENT_DEV_CONFIG=1
                            </code>
                            . Client audio/gate overrides remain active.
                          </div>
                        )}
                        {visibleSpecs.map((spec) => {
                          const modified = isSpecModified(spec);
                          const currentVal = getSpecCurrentValue(spec);
                          const badge = getApplyModeBadge(spec);
                          const knobDisabled = isServerSectionDisabled;

                          return (
                            <div
                              key={spec.key}
                              data-testid={`dev-knob-${spec.key}`}
                              className={`px-3 py-2.5 space-y-1.5 ${
                                modified
                                  ? 'bg-violet-50/35 dark:bg-violet-950/15'
                                  : ''
                              } ${knobDisabled ? 'opacity-60' : ''}`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0 space-y-0.5">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    {modified && (
                                      <span
                                        aria-label="Modified"
                                        className="w-1.5 h-1.5 rounded-full bg-violet-500 shrink-0"
                                      />
                                    )}
                                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                                      {spec.label}
                                    </span>
                                    <span
                                      className={`px-1.5 py-px rounded-full text-[9px] font-semibold border ${badge.className}`}
                                    >
                                      {badge.label}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-2 flex-wrap font-mono text-[10px] text-slate-500 dark:text-slate-400">
                                    <span>{spec.constantName}</span>
                                    <span className="opacity-70">
                                      def: {formatDefaultValue(spec)}
                                    </span>
                                  </div>
                                </div>

                                <div className="flex items-center gap-1.5 shrink-0">
                                  {modified && (
                                    <button
                                      type="button"
                                      disabled={knobDisabled}
                                      onClick={() => handleResetSpec(spec)}
                                      title={`Reset ${spec.label} to default`}
                                      aria-label={`Reset ${spec.label} to default`}
                                      data-testid={`dev-reset-${spec.key}`}
                                      className="p-1.5 rounded-lg text-slate-400 hover:text-violet-600 dark:hover:text-violet-400 hover:bg-violet-50 dark:hover:bg-violet-950/40 transition-colors cursor-pointer disabled:cursor-not-allowed"
                                    >
                                      <RotateCcw className="w-3.5 h-3.5" />
                                    </button>
                                  )}

                                  {spec.control === 'boolean' && (
                                    <button
                                      type="button"
                                      role="switch"
                                      aria-checked={Boolean(currentVal)}
                                      aria-label={spec.label}
                                      disabled={knobDisabled}
                                      data-testid={`dev-toggle-${spec.key}`}
                                      onClick={() =>
                                        handleUpdateSpecValue(
                                          spec,
                                          !currentVal
                                        )
                                      }
                                      className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors cursor-pointer disabled:cursor-not-allowed ${
                                        currentVal
                                          ? 'bg-violet-600 border-violet-600 dark:bg-violet-500 dark:border-violet-500'
                                          : 'bg-slate-200 border-slate-300 dark:bg-slate-800 dark:border-slate-700'
                                      }`}
                                    >
                                      <span
                                        className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transform transition-transform ${
                                          currentVal
                                            ? 'translate-x-5'
                                            : 'translate-x-1'
                                        }`}
                                      />
                                    </button>
                                  )}
                                </div>
                              </div>

                              <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                                {spec.description}
                              </p>

                              {spec.control === 'select' &&
                                spec.options &&
                                (spec.options.length <= 4 ? (
                                  <div
                                    role="group"
                                    aria-label={spec.label}
                                    className="flex flex-wrap gap-1 pt-0.5"
                                  >
                                    {spec.options.map((opt) => {
                                      const active = currentVal === opt.value;
                                      return (
                                        <button
                                          key={String(opt.value)}
                                          type="button"
                                          disabled={knobDisabled}
                                          aria-pressed={active}
                                          data-testid={`dev-opt-${spec.key}-${String(opt.value)}`}
                                          onClick={() =>
                                            handleUpdateSpecValue(
                                              spec,
                                              opt.value
                                            )
                                          }
                                          className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer disabled:cursor-not-allowed ${
                                            active
                                              ? 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-slate-950 dark:border-white'
                                              : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                                          }`}
                                        >
                                          {opt.label}
                                        </button>
                                      );
                                    })}
                                  </div>
                                ) : (
                                  <div className="pt-0.5">
                                    <select
                                      value={String(currentVal ?? '')}
                                      disabled={knobDisabled}
                                      aria-label={spec.label}
                                      data-testid={`dev-select-${spec.key}`}
                                      onChange={(e) => {
                                        const matched = spec.options?.find(
                                          (o) =>
                                            String(o.value) === e.target.value
                                        );
                                        if (matched) {
                                          handleUpdateSpecValue(
                                            spec,
                                            matched.value
                                          );
                                        }
                                      }}
                                      className="w-full min-h-[34px] px-2.5 rounded-lg bg-slate-50 dark:bg-[#0B1117] border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500 disabled:cursor-not-allowed"
                                    >
                                      {spec.options.map((opt) => (
                                        <option
                                          key={String(opt.value)}
                                          value={String(opt.value)}
                                        >
                                          {opt.label}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                ))}

                              {spec.control === 'number' &&
                                typeof currentVal === 'number' && (
                                  <NumberKnobControl
                                    specKey={spec.key}
                                    value={currentVal}
                                    min={spec.min ?? 0}
                                    max={spec.max ?? 100}
                                    step={spec.step ?? 1}
                                    integer={Boolean(spec.integer)}
                                    unit={spec.unit}
                                    disabled={knobDisabled}
                                    ariaLabel={spec.label}
                                    onChange={(nextNum) =>
                                      handleUpdateSpecValue(spec, nextNum)
                                    }
                                  />
                                )}

                              {spec.control === 'nullable-number' && (
                                <div className="space-y-1.5 pt-0.5">
                                  <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={currentVal === null}
                                      disabled={knobDisabled}
                                      data-testid={`dev-auto-${spec.key}`}
                                      onChange={(e) => {
                                        if (e.target.checked) {
                                          handleUpdateSpecValue(spec, null);
                                        } else {
                                          const startVal = Math.max(
                                            spec.min ?? 0,
                                            Math.min(spec.max ?? 1, 0.3)
                                          );
                                          handleUpdateSpecValue(spec, startVal);
                                        }
                                      }}
                                      className="rounded border-slate-300 dark:border-slate-600 accent-violet-600"
                                    />
                                    <span>Auto (use model default)</span>
                                  </label>
                                  {typeof currentVal === 'number' && (
                                    <NumberKnobControl
                                      specKey={spec.key}
                                      value={currentVal}
                                      min={spec.min ?? 0}
                                      max={spec.max ?? 1.5}
                                      step={spec.step ?? 0.05}
                                      integer={Boolean(spec.integer)}
                                      unit={spec.unit}
                                      disabled={knobDisabled}
                                      ariaLabel={spec.label}
                                      onChange={(nextNum) =>
                                        handleUpdateSpecValue(spec, nextNum)
                                      }
                                    />
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              }
            )
          )}
        </div>
      </div>
    </ModalOverlay>
  );
};
