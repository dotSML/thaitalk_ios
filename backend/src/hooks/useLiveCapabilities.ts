import { useEffect, useState } from 'react';
import type { LiveModelId, LiveTtsBackend } from '../types/translator.ts';
import {
  fetchLiveCapabilities,
  type LiveCapabilities,
} from '../utils/api.ts';
import {
  DEFAULT_LIVE_MODEL,
  getLiveModelSpec,
  LIVE_LLM_MODELS,
  LIVE_MODELS,
  LIVE_TTS_OPTIONS,
  parseLiveModel,
  parseLiveTts,
} from '../utils/liveModels.ts';

export interface EffectiveLiveModelResolution {
  effectiveModel: LiveModelId;
  isSavedModelUnavailable: boolean;
  isGatheringFallback: boolean;
  availableMap: ReadonlyMap<LiveModelId, boolean> | null;
}

export interface EffectiveLiveTtsResolution {
  effectiveTts: LiveTtsBackend;
  isCoupledNative: boolean;
  isSavedTtsUnavailable: boolean;
  availableMap: ReadonlyMap<LiveTtsBackend, boolean> | null;
}

/**
 * Resolves which unified Live translator model should actually be used for WS sessions
 * and UI summaries, while preserving the user's saved `settings.liveModel` in localStorage
 * without clobbering it.
 *
 * - When `capabilities === null` (offline / older server / initial load):
 *   if `gatheringMode` is enabled and `savedModel` does not support Gathering, falls back
 *   to `DEFAULT_LIVE_MODEL` with `isGatheringFallback: true`; otherwise keeps `savedModel`.
 * - When `capabilities` is present:
 *   builds an availability map across all 5 canonical models.
 *   In Gathering mode, restricts candidates to `LIVE_LLM_MODELS` (`supportsGathering: true`).
 *   If `savedModel` lacks a configured provider key, falls back in order:
 *   `capabilities.defaultModel` (if eligible & available), then `LIVE_LLM_MODELS`,
 *   then `gemini-4-live`, then `soniox-direct`.
 */
export function resolveEffectiveLiveModel(
  savedModel: LiveModelId,
  capabilities: LiveCapabilities | null,
  options?: { gatheringMode?: boolean }
): EffectiveLiveModelResolution {
  const normalizedSaved = parseLiveModel(savedModel);
  const savedSpec = getLiveModelSpec(normalizedSaved);
  const gatheringMode = Boolean(options?.gatheringMode);

  if (!capabilities) {
    if (gatheringMode && !savedSpec.supportsGathering) {
      return {
        effectiveModel: DEFAULT_LIVE_MODEL,
        isSavedModelUnavailable: false,
        isGatheringFallback: true,
        availableMap: null,
      };
    }
    return {
      effectiveModel: normalizedSaved,
      isSavedModelUnavailable: false,
      isGatheringFallback: false,
      availableMap: null,
    };
  }

  const availableMap = new Map<LiveModelId, boolean>();
  for (const entry of capabilities.models) {
    availableMap.set(entry.id, entry.available);
  }
  for (const spec of LIVE_MODELS) {
    if (!availableMap.has(spec.id)) {
      availableMap.set(spec.id, capabilities.providers[spec.provider]);
    }
  }

  const poolSpecs = gatheringMode ? LIVE_LLM_MODELS : LIVE_MODELS;
  const poolIds = new Set<LiveModelId>(poolSpecs.map((spec) => spec.id));

  if (gatheringMode && !savedSpec.supportsGathering) {
    const llmPreferenceOrder: LiveModelId[] = [];
    const pushLlm = (id: LiveModelId) => {
      if (poolIds.has(id) && !llmPreferenceOrder.includes(id)) {
        llmPreferenceOrder.push(id);
      }
    };
    pushLlm(DEFAULT_LIVE_MODEL);
    pushLlm(capabilities.defaultModel);
    for (const spec of LIVE_LLM_MODELS) {
      pushLlm(spec.id);
    }

    const availableLlm = llmPreferenceOrder.find(
      (id) => availableMap.get(id) === true
    );
    if (availableLlm) {
      return {
        effectiveModel: availableLlm,
        isSavedModelUnavailable: false,
        isGatheringFallback: true,
        availableMap,
      };
    }

    return {
      effectiveModel: DEFAULT_LIVE_MODEL,
      isSavedModelUnavailable: true,
      isGatheringFallback: true,
      availableMap,
    };
  }

  if (availableMap.get(normalizedSaved) !== false) {
    return {
      effectiveModel: normalizedSaved,
      isSavedModelUnavailable: false,
      isGatheringFallback: false,
      availableMap,
    };
  }

  const fallbackOrder: LiveModelId[] = [];
  const pushUnique = (id: LiveModelId) => {
    if (poolIds.has(id) && !fallbackOrder.includes(id)) {
      fallbackOrder.push(id);
    }
  };

  pushUnique(capabilities.defaultModel);
  for (const spec of LIVE_LLM_MODELS) {
    pushUnique(spec.id);
  }
  pushUnique('gemini-4-live');
  pushUnique('soniox-direct');

  const fallbackModel = fallbackOrder.find(
    (id) => availableMap.get(id) === true
  );

  return {
    effectiveModel: fallbackModel ?? normalizedSaved,
    isSavedModelUnavailable: true,
    isGatheringFallback: false,
    availableMap,
  };
}

/**
 * Resolves which Live TTS backend should actually be used for WS sessions,
 * while preserving the user's saved `settings.liveTts` in localStorage without clobbering it.
 *
 * - When `effectiveModel` has a coupled built-in voice (`!supportsTtsSelection`, i.e., `gemini-4-live`),
 *   returns `{ effectiveTts: savedTts, isCoupledNative: true, isSavedTtsUnavailable: false, availableMap }`.
 * - Otherwise resolves availability via `capabilities.ttsBackends` / `capabilities.providers`,
 *   falling back to an available TTS backend when `savedTts` lacks a configured key.
 */
export function resolveEffectiveLiveTts(
  savedTts: LiveTtsBackend,
  effectiveModel: LiveModelId,
  capabilities: LiveCapabilities | null
): EffectiveLiveTtsResolution {
  const normalizedSaved = parseLiveTts(savedTts);
  const modelSpec = getLiveModelSpec(effectiveModel);

  let availableMap: Map<LiveTtsBackend, boolean> | null = null;
  if (capabilities) {
    availableMap = new Map<LiveTtsBackend, boolean>();
    for (const entry of capabilities.ttsBackends) {
      availableMap.set(entry.id, entry.available);
    }
    for (const option of LIVE_TTS_OPTIONS) {
      if (!availableMap.has(option.id)) {
        availableMap.set(option.id, capabilities.providers[option.provider]);
      }
    }
  }

  if (!modelSpec.supportsTtsSelection) {
    return {
      effectiveTts: normalizedSaved,
      isCoupledNative: true,
      isSavedTtsUnavailable: false,
      availableMap,
    };
  }

  if (!availableMap) {
    return {
      effectiveTts: normalizedSaved,
      isCoupledNative: false,
      isSavedTtsUnavailable: false,
      availableMap: null,
    };
  }

  if (availableMap.get(normalizedSaved) !== false) {
    return {
      effectiveTts: normalizedSaved,
      isCoupledNative: false,
      isSavedTtsUnavailable: false,
      availableMap,
    };
  }

  const firstAvailable =
    (availableMap.get(capabilities!.defaultTts) === true
      ? capabilities!.defaultTts
      : undefined) ??
    LIVE_TTS_OPTIONS.find((option) => availableMap.get(option.id) === true)?.id;

  return {
    effectiveTts: firstAvailable ?? normalizedSaved,
    isCoupledNative: false,
    isSavedTtsUnavailable: true,
    availableMap,
  };
}

/**
 * Fetches server Live model & TTS capabilities once on mount, retrying when the browser
 * fires `'online'` if capabilities have not yet loaded.
 */
export function useLiveCapabilities(): LiveCapabilities | null {
  const [capabilities, setCapabilities] = useState<LiveCapabilities | null>(
    null
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;

    let cancelled = false;
    let loaded = false;
    let activeController: AbortController | null = null;

    const load = async () => {
      if (cancelled || loaded) return;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const result = await fetchLiveCapabilities(controller.signal);
      if (cancelled || controller.signal.aborted || !result) return;
      loaded = true;
      setCapabilities(result);
    };

    void load();

    const handleOnline = () => {
      if (!loaded) {
        void load();
      }
    };

    window.addEventListener('online', handleOnline);
    return () => {
      cancelled = true;
      activeController?.abort();
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  return capabilities;
}
