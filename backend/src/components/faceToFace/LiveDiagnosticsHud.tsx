import React, { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Settings2,
} from 'lucide-react';
import type {
  LiveDiagnosticsState,
  LiveModelId,
  LiveTtsBackend,
} from '../../types/translator';
import type { LiveStreamState } from '../../hooks/useVoiceRecorder';
import type { DevSettingsState } from '../../utils/devSettings';

export interface LiveDiagnosticsHudProps {
  diagnostics: LiveDiagnosticsState | null;
  liveState: LiveStreamState;
  audioLevel: number;
  effectiveLiveModel: LiveModelId;
  effectiveLiveTts: LiveTtsBackend;
  devSettings: DevSettingsState;
  onOpenDevSettings: () => void;
  placement?: 'floating' | 'inline';
}

function formatShortModel(raw: string | null | undefined): string {
  if (!raw) return 'idle';
  return raw
    .replace('soniox-stt-rt-v6', 'snx')
    .replace('soniox-tts-rt-v2', 'snx-tts')
    .replace('gemini-3.8-tts', 'g3.8')
    .replace('gemini-4-hydrogen', 'g4-H')
    .replace('gemini-4-neon', 'g4-N')
    .replace('gemini-4-live', 'g4-live')
    .replace('claude-haiku-5-5', 'haiku5.5')
    .replace('gpt-6-luna-fast', 'luna-fast')
    .replace('soniox-direct-text', 'direct-txt');
}

function formatMs(val: number | null | undefined): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `${Math.round(val)}ms`;
}

function formatBoolFlag(val: boolean | null | undefined): string {
  if (val === true) return '1';
  if (val === false) return '0';
  return '?';
}

async function copySnapshotText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand below
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', 'true');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export const LiveDiagnosticsHud: React.FC<LiveDiagnosticsHudProps> = ({
  diagnostics,
  liveState,
  audioLevel,
  effectiveLiveModel,
  effectiveLiveTts,
  devSettings,
  onOpenDevSettings,
  placement = 'floating',
}) => {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const telemetry = diagnostics?.latestTurnTelemetry ?? null;
  const fullModel = diagnostics?.sessionModel || effectiveLiveModel;
  const shortModel = formatShortModel(fullModel);
  const sttRegion = diagnostics?.sttRegion ?? telemetry?.sttRegion ?? null;
  const sttBackend = diagnostics?.sttBackend ?? telemetry?.sttBackend ?? null;
  const sttLabel = sttBackend
    ? sttBackend === 'gemini-transcribe-live-1'
      ? 'Gemini STT'
      : sttBackend === 'soniox-stt-rt-v6'
      ? 'Soniox STT'
      : sttBackend
    : null;
  const isFullDuplex = Boolean(diagnostics?.isFullDuplex);
  const duplexFallbackReason = diagnostics?.duplexFallbackReason ?? null;
  const frameRms = diagnostics?.frameRms ?? 0;
  const noiseFloor = diagnostics?.noiseFloor ?? 0;
  const gateOpen = Boolean(diagnostics?.gateOpen);
  const shieldReason = diagnostics?.shieldReason ?? null;
  const isShielded = Boolean(shieldReason && shieldReason !== 'open');

  // Visually responsive RMS bar (sqrt curve maps quiet speech RMS 0.002..0.15 clearly into 0..100%)
  const meterRatio =
    frameRms > 0
      ? Math.min(1, Math.sqrt(frameRms / 0.16))
      : Math.min(1, Math.max(0, audioLevel));
  const meterPercent = Math.round(meterRatio * 100);

  const summaryLatency =
    telemetry?.e2eMs !== undefined
      ? `E2E ${formatMs(telemetry.e2eMs)}`
      : telemetry?.mtTtftMs !== undefined
      ? `TTFT ${formatMs(telemetry.mtTtftMs)}`
      : diagnostics?.clientTtftMs !== null &&
        diagnostics?.clientTtftMs !== undefined
      ? `cTTFT ${formatMs(diagnostics.clientTtftMs)}`
      : 'E2E —';

  const dotClass =
    liveState === 'listening'
      ? 'bg-emerald-400 animate-pulse'
      : liveState === 'speaking' || liveState === 'translating'
      ? 'bg-violet-400 animate-pulse'
      : liveState === 'connecting' ||
        liveState === 'reconnecting' ||
        liveState === 'muted'
      ? 'bg-amber-400'
      : 'bg-slate-400';

  const handleCopySnapshot = async () => {
    const bundle = {
      timestamp: new Date().toISOString(),
      liveModel: effectiveLiveModel,
      liveTts: effectiveLiveTts,
      liveState,
      devOverrides: {
        client: devSettings.client,
        server: devSettings.server,
      },
      diagnostics,
      latestTurnTelemetry: telemetry,
    };
    const ok = await copySnapshotText(JSON.stringify(bundle, null, 2));
    if (ok) {
      setCopied(true);
    }
  };

  const track = diagnostics?.track ?? null;
  const captureModeShort =
    diagnostics?.captureMode === 'worklet'
      ? 'worklet'
      : diagnostics?.captureMode === 'script-processor'
      ? 'scriptProc'
      : '—';
  const sampleRateLabel =
    track && track.sampleRateHz > 0 ? `${Math.round(track.sampleRateHz / 1000)}k` : '—';
  const aecStr = track ? track.aecStatus : '?';
  const nsStr = formatBoolFlag(track?.noiseSuppression);
  const agcStr = formatBoolFlag(track?.autoGainControl);
  const isShedding = Boolean(telemetry?.shedLoad || diagnostics?.rtfShedding);

  const hudCard = (
    <div
      lang="en"
      data-testid="live-diagnostics-hud"
      className="pointer-events-auto rounded-xl border border-slate-700/80 bg-slate-950/90 text-slate-100 shadow-lg backdrop-blur-md px-2.5 py-1.5 font-mono text-[10px] leading-tight select-text"
    >
      {/* Compact 1-line summary bar */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 overflow-hidden">
          <span
            aria-label={`Live state: ${liveState}`}
            className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`}
          />
          <span
            title={fullModel}
            className="font-semibold text-slate-100 truncate max-w-[140px] sm:max-w-[200px]"
          >
            {shortModel}
          </span>
          {sttLabel && (
            <span className="px-1 py-px rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 shrink-0">
              {sttLabel}
            </span>
          )}
          {sttRegion && (
            <span className="px-1 py-px rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 uppercase shrink-0">
              {sttRegion}
            </span>
          )}
          <span
            title={
              duplexFallbackReason
                ? `Duplex fallback: ${duplexFallbackReason}`
                : isFullDuplex
                ? 'Full-Duplex active'
                : 'Half-Duplex'
            }
            className={`px-1 py-px rounded border font-bold shrink-0 ${
              isFullDuplex
                ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                : 'bg-amber-500/20 text-amber-300 border-amber-500/30'
            }`}
          >
            {isFullDuplex ? 'FD' : 'HD'}
          </span>

          {/* Mini live RMS bar */}
          <div
            aria-label={`Mic RMS ${frameRms.toFixed(4)}`}
            title={`RMS ${frameRms.toFixed(4)} / Floor ${noiseFloor.toFixed(4)}`}
            className="w-10 sm:w-14 h-2 rounded-full bg-slate-800 overflow-hidden border border-slate-700/80 shrink-0"
          >
            <div
              className={`h-full transition-[width] duration-150 ${
                isShielded
                  ? 'bg-amber-400'
                  : gateOpen
                  ? 'bg-emerald-400'
                  : 'bg-slate-400'
              }`}
              style={{ width: `${meterPercent}%` }}
            />
          </div>

          <span className="text-slate-300 whitespace-nowrap shrink-0">
            {summaryLatency}
          </span>

          {telemetry?.dropReason && (
            <span
              data-testid="live-diagnostics-drop-badge"
              className="px-1 py-px rounded bg-rose-500/25 text-rose-200 border border-rose-500/40 font-semibold truncate max-w-[110px]"
              title={`Dropped: ${telemetry.dropReason}`}
            >
              DROP:{telemetry.dropReason}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void handleCopySnapshot()}
            title="Copy diagnostics JSON snapshot"
            aria-label="Copy diagnostics snapshot"
            data-testid="live-diagnostics-hud-copy-btn"
            className="p-1 rounded-md hover:bg-slate-800 text-slate-300 hover:text-white transition-colors cursor-pointer"
          >
            {copied ? (
              <Check className="w-3 h-3 text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy className="w-3 h-3" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={onOpenDevSettings}
            title="Open Developer Settings"
            aria-label="Open Developer Settings"
            data-testid="live-diagnostics-hud-settings-btn"
            className="p-1 rounded-md hover:bg-slate-800 text-slate-300 hover:text-white transition-colors cursor-pointer"
          >
            <Settings2 className="w-3 h-3" aria-hidden="true" />
          </button>

          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            title={expanded ? 'Collapse diagnostics' : 'Expand diagnostics'}
            aria-label={
              expanded ? 'Collapse diagnostics HUD' : 'Expand diagnostics HUD'
            }
            data-testid="live-diagnostics-hud-toggle"
            className="p-1 rounded-md hover:bg-slate-800 text-slate-300 hover:text-white transition-colors cursor-pointer"
          >
            {expanded ? (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* Expanded 3 crisp monospace diagnostic lines */}
      {expanded && (
        <div
          data-testid="live-diagnostics-hud-expanded"
          className="mt-1.5 pt-1.5 border-t border-slate-800 space-y-1 text-[10px] text-slate-300"
        >
          {/* Line 1: Pipeline */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-slate-500 uppercase">PIPE</span>
            <span className="text-slate-100">{fullModel}</span>
            <span>stt:{sttBackend ?? 'builtin'}</span>
            <span>reg:{sttRegion ?? '—'}</span>
            <span>st:{liveState}</span>
            <span>
              {isFullDuplex ? 'FD' : 'HD'}
              {duplexFallbackReason ? `(${duplexFallbackReason})` : ''}
            </span>
            <span>
              cap:{captureModeShort}@{sampleRateLabel}
            </span>
            <span>
              AEC:{aecStr} NS:{nsStr} AGC:{agcStr}
            </span>
            <span>reconn:{diagnostics?.reconnectAttempts ?? 0}</span>
            <span>RTT:{formatMs(diagnostics?.wsRttMs)}</span>
          </div>

          {/* Line 2: Audio & Gate */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-slate-500 uppercase">AUD</span>
            <div className="w-16 h-2 rounded-full bg-slate-800 overflow-hidden border border-slate-700 shrink-0">
              <div
                className={`h-full transition-[width] duration-150 ${
                  isShielded
                    ? 'bg-amber-400'
                    : gateOpen
                    ? 'bg-emerald-400'
                    : 'bg-slate-400'
                }`}
                style={{ width: `${meterPercent}%` }}
              />
            </div>
            <span>RMS:{frameRms.toFixed(4)}</span>
            <span>Flr:{noiseFloor.toFixed(4)}</span>
            <span>
              SNR:
              {diagnostics?.snrDb !== null && diagnostics?.snrDb !== undefined
                ? `${diagnostics.snrDb.toFixed(1)}dB`
                : '—'}
            </span>
            <span
              className={`px-1 py-px rounded font-semibold ${
                isShielded
                  ? 'bg-amber-500/25 text-amber-200'
                  : gateOpen
                  ? 'bg-emerald-500/25 text-emerald-200'
                  : 'bg-slate-800 text-slate-400'
              }`}
            >
              {isShielded
                ? `SHIELD:${shieldReason}`
                : gateOpen
                ? 'OPEN'
                : 'CLOSED'}
            </span>
            <span>src:{diagnostics?.activeSources ?? 0}</span>
            <span>
              underruns:{diagnostics?.playbackUnderrunCount ?? 0} (
              {diagnostics?.playbackUnderrunGapMs ?? 0}ms)
            </span>
          </div>

          {/* Line 3: Turn Metrics */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-slate-500 uppercase">TURN</span>
            <span>STT:{formatMs(telemetry?.sttLagMs)}</span>
            <span>MT:{formatMs(telemetry?.mtTtftMs)}</span>
            <span>TTS:{formatMs(telemetry?.ttsFirstAudioMs)}</span>
            <span>E2E:{formatMs(telemetry?.e2eMs)}</span>
            <span>
              RTF:
              {typeof telemetry?.rtf === 'number'
                ? telemetry.rtf.toFixed(2)
                : '—'}
            </span>
            {isShedding && (
              <span className="px-1 py-px rounded bg-rose-500/30 text-rose-200 font-bold">
                SHED
              </span>
            )}
            <span>
              cTTFT/A:{formatMs(diagnostics?.clientTtftMs)}/
              {formatMs(diagnostics?.clientTtfaMs)}
            </span>
            <span>
              WPM:
              {diagnostics?.speakingRateWpm !== null &&
              diagnostics?.speakingRateWpm !== undefined
                ? diagnostics.speakingRateWpm
                : '—'}
            </span>
            {diagnostics?.lastHealthEvent && (
              <span className="px-1 py-px rounded bg-amber-500/20 text-amber-200">
                evt:{diagnostics.lastHealthEvent.code}
              </span>
            )}
            {telemetry?.dropReason && (
              <span className="px-1 py-px rounded bg-rose-500/30 text-rose-100 border border-rose-500/40 font-semibold">
                DROP:{telemetry.dropReason}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );

  if (placement === 'inline') {
    return (
      <div className="w-full max-w-3xl mx-auto px-3 sm:px-5 pt-1.5 pb-0.5">
        {hudCard}
      </div>
    );
  }

  return (
    <div className="pointer-events-none fixed bottom-[calc(5.25rem+env(safe-area-inset-bottom,0px))] left-2 right-2 sm:left-auto sm:right-3 sm:max-w-[680px] z-30">
      {hudCard}
    </div>
  );
};
