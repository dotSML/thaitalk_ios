import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SHIP_GATE_THRESHOLDS,
  buildTabletopScorecard,
  compareScorecards,
  renderComparisonMarkdown,
  renderScorecardMarkdown,
} from './scorecard.ts';
import type {
  IngestedSessionMetadata,
  ShipGateEvaluation,
  TabletopMetricsSummary,
  TabletopReplayResult,
  TabletopScorecard,
  TurnReplayObservation,
} from './types.ts';

function makeMetadata(
  overrides: Partial<IngestedSessionMetadata> = {}
): IngestedSessionMetadata {
  return {
    sourceKind: 'stage_e_folder',
    sourcePath: '/tmp/tabletop-session',
    sessionId: 'sess-1',
    recordedAt: '2026-12-30T00:00:00.000Z',
    buildVersion: '1.9.134-f',
    stageLabel: 'Stage F Candidate',
    aecBackend: 'vpio_videoChat',
    sampleRateHz: 16000,
    ...overrides,
  };
}

function makeObservation(
  overrides: Partial<TurnReplayObservation> = {}
): TurnReplayObservation {
  return {
    turnId: 'turn-1',
    subcorpus: 'fleurs',
    lang: 'en',
    side: 'near',
    asymmetryDb: 0,
    ambientDba: 60,
    durationMs: 2000,
    overlapOffsetMs: null,
    isQuietRoomSingleTalk: false,
    referenceText: 'hello world',
    hypothesisText: 'hello world',
    provisionalTexts: [],
    outputText: 'hello world',
    inputConfidence: 0.9,
    sttLatencyMs: 300,
    e2eLatencyMs: 700,
    bargeInReceived: false,
    guardrailRejectCount: 0,
    echoLeakDetected: false,
    phantomTokens: [],
    healthCodes: [],
    ...overrides,
  };
}

function makeReplay(
  overrides: Partial<TabletopReplayResult> = {}
): TabletopReplayResult {
  return {
    metadata: makeMetadata(),
    replayMode: 'offline_jsonl',
    wireProtocol: 'kpa2',
    liveModelId: 'soniox_sts_v6',
    observations: [],
    voiceCloneHarvest6sMsBySpeaker: {},
    ttsPlayouts: [],
    bargeInDucks: [],
    echoShieldEvents: [],
    systemSamples: [],
    erleSamples: [],
    warnings: [],
    ...overrides,
  };
}

function makeBaselineReplay(): TabletopReplayResult {
  return makeReplay({
    metadata: makeMetadata({
      buildVersion: '1.9.128',
      stageLabel: 'Stage E Baseline',
      aecBackend: 'vpio_voiceChat',
      sessionId: 'sess-baseline',
    }),
    observations: [
      makeObservation({
        turnId: 'baseline-far-18',
        side: 'far',
        asymmetryDb: -18,
        referenceText: 'one two three four',
        hypothesisText: 'one two three',
      }),
      makeObservation({
        turnId: 'baseline-estonian-wrong',
        lang: 'et',
        side: 'far',
        asymmetryDb: -12,
        referenceText: 'saada',
        hypothesisText: 'sada',
        phoneticMeta: {
          estonianQuantity: {
            pairId: 'saada',
            expectedQuantity: 'Q3',
            targetForm: 'saada',
            distractorForms: ['sada'],
          },
        },
      }),
      makeObservation({
        turnId: 'baseline-near-clean',
        side: 'near',
        asymmetryDb: 0,
        ambientDba: 40,
        referenceText: 'hello world',
        hypothesisText: 'hello world',
      }),
      makeObservation({
        turnId: 'baseline-voiced-stop',
        lang: 'th',
        side: 'far',
        asymmetryDb: -12,
        referenceText: 'บา',
        hypothesisText: 'บา',
        phoneticMeta: {
          thaiStopVoicing: {
            targetWord: 'บา',
            category: 'voiced',
            devoicedConfusable: 'ปา',
          },
        },
      }),
    ],
    systemSamples: [
      {
        type: 'system_sample',
        tsMs: 0,
        cpuPct: 2,
        thermalState: 'nominal',
      },
    ],
    erleSamples: [
      {
        turnId: 'erle-baseline',
        erleDb: 28,
        activeFrames: 50,
        adaptationWindowMs: 5000,
        measureWindowMs: 12000,
      },
    ],
  });
}

function makeCandidateReplay(): TabletopReplayResult {
  const gatheringObservations: TurnReplayObservation[] = [];
  for (let i = 0; i < 10; i += 1) {
    gatheringObservations.push(
      makeObservation({
        turnId: `gathering-${i}`,
        subcorpus: 'gathering_f0',
        referenceText: 'hello',
        hypothesisText: 'hello',
        sttLatencyMs: null,
        e2eLatencyMs: null,
        gathering: {
          speakerId: 'spk-1',
          estimatedF0Hz: 120,
          groundTruthF0Hz: 120.2,
          f0AbsErrorHz: 0.2,
          inferredGender: 'male',
          expectedGender: 'male',
          genderCorrect: true,
          rmsDbfs: -46,
          cleanDurationMs: 1000,
        },
      })
    );
  }
  return makeReplay({
    metadata: makeMetadata({
      buildVersion: '1.9.134-f',
      stageLabel: 'Stage F Candidate',
      aecBackend: 'vpio_videoChat',
      sessionId: 'sess-candidate',
      dspDelayMs: 1.0,
    }),
    observations: [
      makeObservation({
        turnId: 'far-18',
        side: 'far',
        asymmetryDb: -18,
        referenceText: 'one two three four five six seven eight nine ten',
        hypothesisText: 'one two three four five six seven eight nine',
      }),
      makeObservation({
        turnId: 'thai-particle',
        lang: 'th',
        side: 'far',
        asymmetryDb: -12,
        referenceText: 'ขอบคุณนะครับ',
        hypothesisText: 'ขอบคุณนะครับ',
      }),
      makeObservation({
        turnId: 'short-12',
        side: 'far',
        asymmetryDb: -12,
        durationMs: 1000,
        referenceText: 'yes',
        hypothesisText: 'yes',
      }),
      makeObservation({
        turnId: 'short-18',
        side: 'far',
        asymmetryDb: -18,
        durationMs: 1000,
        referenceText: 'yes',
        hypothesisText: 'yes',
      }),
      makeObservation({
        turnId: 'estonian-ok',
        lang: 'et',
        side: 'far',
        asymmetryDb: -12,
        referenceText: 'kalla',
        hypothesisText: 'kalla',
        phoneticMeta: {
          estonianQuantity: {
            pairId: 'kala-kalla',
            expectedQuantity: 'Q2',
            targetForm: 'kalla',
            distractorForms: ['kala'],
          },
        },
      }),
      makeObservation({
        turnId: 'double-talk',
        overlapOffsetMs: -250,
        referenceText: 'Wait',
        hypothesisText: 'wait',
      }),
      makeObservation({
        turnId: 'clean-near',
        side: 'near',
        asymmetryDb: 0,
        ambientDba: 40,
        referenceText: 'hello world',
        hypothesisText: 'hello world',
      }),
      makeObservation({
        turnId: 'voiced-stop',
        lang: 'th',
        side: 'far',
        asymmetryDb: -12,
        referenceText: 'บา',
        hypothesisText: 'บา',
        phoneticMeta: {
          thaiStopVoicing: {
            targetWord: 'บา',
            category: 'voiced',
            devoicedConfusable: 'ปา',
          },
        },
      }),
      ...gatheringObservations,
    ],
    voiceCloneHarvest6sMsBySpeaker: { 'spk-1': 7000 },
    ttsPlayouts: [
      {
        type: 'tts_playout',
        turnId: 'playout-1',
        ttsText: 'สวัสดีครับ',
        startedAtMs: 0,
        endedAtMs: 1000,
        isQuietRoomSingleTalk: true,
        phantomSttTokens: [],
      },
    ],
    bargeInDucks: [
      {
        type: 'barge_in_duck',
        turnId: 'short-12',
        speechOnsetMs: 0,
        duckAppliedMs: 30,
        latencyMs: 30,
        tier: 'A',
      },
    ],
    echoShieldEvents: [
      {
        type: 'echo_shield_event',
        tsMs: 0,
        halfDuplexFallbackEngaged: false,
      },
    ],
    systemSamples: [
      {
        type: 'system_sample',
        tsMs: 0,
        cpuPct: 2,
        thermalState: 'nominal',
      },
    ],
    erleSamples: [
      {
        turnId: 'erle-candidate',
        erleDb: 35,
        activeFrames: 50,
        adaptationWindowMs: 5000,
        measureWindowMs: 12000,
      },
    ],
    warnings: ['synthetic fixture'],
  });
}

function baseMetrics(
  overrides: Partial<TabletopMetricsSummary> = {}
): TabletopMetricsSummary {
  return {
    perLangSide: [],
    nearErrorRateAt0Db: 0.05,
    cleanSpeechErrorRate: 0.02,
    farErrorRateAtMinus12Db: 0.1,
    farErrorRateAtMinus18Db: 0.1,
    farSideAsymmetryDelta: 0.05,
    thaiFiveToneAccuracy: 1,
    thaiFiveToneCount: 10,
    thaiVoicedStopSurvival: 1,
    thaiVoicedStopDevoicingRate: 0,
    thaiVoicedStopCount: 10,
    thaiFinalParticleRecallAtMinus12Db: 0.95,
    thaiFinalParticleExpectedCount: 20,
    thaiFinalParticleMatchedCount: 19,
    estonianQ2Q3Accuracy: 0.9,
    estonianQ2Q3ErrorRate: 0.1,
    estonianQ2Q3Count: 10,
    firstSyllableDeletionRate: 0,
    firstSyllableTurnCount: 10,
    shortTurnDropRateAtMinus12Db: 0,
    shortTurnCountAtMinus12Db: 10,
    shortTurnDropRateAtMinus18Db: 0.01,
    shortTurnCountAtMinus18Db: 10,
    singleTalkErleDb: 34,
    erleIntervalCount: 2,
    quietRoomEchoLeakRate: 0,
    quietRoomTtsTurnCount: 4,
    quietRoomEchoLeakCount: 0,
    halfDuplexFallbackRate: 0,
    halfDuplexFallbackEventCount: 0,
    doubleTalkFirstWordSurvival: 0.95,
    doubleTalkTurnCount: 20,
    localTierADuckingLatencyP50Ms: 30,
    localTierADuckingLatencyP95Ms: 50,
    localTierADuckingCount: 5,
    sttLatencyP50Ms: 250,
    sttLatencyP95Ms: 500,
    e2eLatencyP50Ms: 600,
    e2eLatencyP95Ms: 900,
    gatheringF0ValidCoverage: 0.95,
    gatheringF0EligibleCount: 20,
    gatheringF0MaeHz: 1.5,
    gatheringGenderAccuracy: 0.97,
    gatheringGenderCount: 20,
    voiceCloneHarvest6sMedianMs: 8000,
    dspDelayMs: 1.0,
    clientCpuMeanPct: 2.0,
    clientCpuP95Pct: 2.8,
    worstThermalState: 'nominal',
    nominalThermalRate: 1,
    systemSampleCount: 30,
    ...overrides,
  };
}

function makeScorecard(
  metrics: TabletopMetricsSummary,
  metadataOverrides: Partial<IngestedSessionMetadata> = {}
): TabletopScorecard {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-30T00:00:00.000Z',
    metadata: makeMetadata(metadataOverrides),
    replayMode: 'offline_jsonl',
    wireProtocol: 'kpa2',
    liveModelId: 'soniox_sts_v6',
    metrics,
    gates: [],
    verdict: 'INCOMPLETE',
    summaryCounts: { passed: 0, failed: 0, na: 0 },
    warnings: [],
  };
}

function gateById(
  gates: readonly ShipGateEvaluation[],
  id: string
): ShipGateEvaluation {
  const gate = gates.find((entry) => entry.id === id);
  assert.ok(gate !== undefined, `missing gate ${id}`);
  return gate;
}

test('SHIP_GATE_THRESHOLDS matches Section 4.3 targets', () => {
  assert.deepEqual(SHIP_GATE_THRESHOLDS, {
    farSideRelativeErrorReductionMin: 0.35,
    thaiFinalParticleRecallMin: 0.92,
    estonianQ2Q3RelativeErrorReductionMin: 0.15,
    shortTurnDropRateMinus12Max: 0.02,
    shortTurnDropRateMinus18Max: 0.05,
    singleTalkErleMinDb: 32,
    erleGainMinDb: 6,
    quietRoomEchoLeakRateMax: 0.005,
    halfDuplexFallbackRateMax: 0,
    doubleTalkFirstWordSurvivalMin: 0.90,
    localTierADuckingLatencyMaxMs: 80,
    gatheringF0CoverageMin: 0.90,
    gatheringF0MaeMaxHz: 3.0,
    gatheringGenderAccuracyMin: 0.95,
    maxDspDelayMs: 2.0,
    maxClientCpuPct: 3.5,
  });
});

test('buildTabletopScorecard returns SHIP when all gates pass with a baseline', () => {
  const baselineScorecard = buildTabletopScorecard(makeBaselineReplay());
  const candidateScorecard = buildTabletopScorecard(
    makeCandidateReplay(),
    baselineScorecard
  );
  assert.equal(candidateScorecard.schemaVersion, 1);
  assert.equal(candidateScorecard.gates.length, 21);
  assert.equal(candidateScorecard.verdict, 'SHIP');
  assert.deepEqual(candidateScorecard.summaryCounts, {
    passed: 21,
    failed: 0,
    na: 0,
  });
  for (const gate of candidateScorecard.gates) {
    assert.equal(gate.status, 'PASS', `${gate.id} should pass`);
  }
  assert.equal(candidateScorecard.metadata.stageLabel, 'Stage F Candidate');
  assert.equal(candidateScorecard.metadata.buildVersion, '1.9.134-f');
  assert.equal(candidateScorecard.metadata.aecBackend, 'vpio_videoChat');
  assert.equal(candidateScorecard.metrics.erleIntervalCount, 1);
});

test('buildTabletopScorecard returns INCOMPLETE without baseline and for empty replays', () => {
  const candidateOnly = buildTabletopScorecard(makeCandidateReplay());
  assert.equal(candidateOnly.verdict, 'INCOMPLETE');
  assert.equal(candidateOnly.summaryCounts.failed, 0);
  assert.equal(candidateOnly.summaryCounts.na, 6);
  assert.equal(candidateOnly.summaryCounts.passed, 15);
  assert.equal(
    gateById(candidateOnly.gates, 'far_side_relative_error_reduction').status,
    'NA'
  );
  assert.equal(
    gateById(candidateOnly.gates, 'estonian_q2_q3_relative_error_reduction')
      .status,
    'NA'
  );
  assert.equal(gateById(candidateOnly.gates, 'erle_gain').status, 'NA');

  const empty = buildTabletopScorecard(makeReplay());
  assert.equal(empty.verdict, 'INCOMPLETE');
  assert.deepEqual(empty.summaryCounts, { passed: 0, failed: 0, na: 21 });
});

test('buildTabletopScorecard returns BLOCK when any gate fails', () => {
  const baselineScorecard = buildTabletopScorecard(makeBaselineReplay());
  const candidate = makeCandidateReplay();
  const blockedReplay = makeReplay({
    ...candidate,
    observations: candidate.observations.map((observation) =>
      observation.turnId === 'short-12'
        ? { ...observation, hypothesisText: '' }
        : observation
    ),
  });
  const blocked = buildTabletopScorecard(blockedReplay, baselineScorecard);
  assert.equal(blocked.verdict, 'BLOCK');
  assert.ok(blocked.summaryCounts.failed > 0);
  assert.equal(
    gateById(blocked.gates, 'short_turn_drop_rate_minus12').status,
    'FAIL'
  );
});

test('compareScorecards computes A/B reductions and gate outcomes', () => {
  const baseline = makeScorecard(
    baseMetrics({
      farErrorRateAtMinus18Db: 0.25,
      estonianQ2Q3ErrorRate: 0.25,
      singleTalkErleDb: 28,
    }),
    {
      stageLabel: 'Stage E Baseline',
      buildVersion: '1.9.128',
      aecBackend: 'vpio_voiceChat',
      sessionId: 'sess-baseline',
    }
  );
  const candidate = makeScorecard(baseMetrics(), {
    stageLabel: 'Stage F Candidate',
    buildVersion: '1.9.134-f',
    aecBackend: 'vpio_videoChat',
    sessionId: 'sess-candidate',
  });
  const report = compareScorecards(baseline, candidate);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.verdict, 'SHIP');
  assert.deepEqual(report.summaryCounts, { passed: 21, failed: 0, na: 0 });
  assert.equal(report.gates.length, 21);
  assert.equal(report.baseline.stageLabel, 'Stage E Baseline');
  assert.equal(report.baseline.buildVersion, '1.9.128');
  assert.equal(report.baseline.aecBackend, 'vpio_voiceChat');
  assert.equal(report.baseline.sessionId, 'sess-baseline');
  assert.equal(report.candidate.stageLabel, 'Stage F Candidate');
  assert.equal(report.candidate.buildVersion, '1.9.134-f');
  assert.equal(report.candidate.aecBackend, 'vpio_videoChat');
  assert.equal(report.candidate.sessionId, 'sess-candidate');
  assert.ok(
    report.farSideRelativeErrorReduction !== null &&
      Math.abs(report.farSideRelativeErrorReduction - 0.6) < 1e-9
  );
  assert.ok(
    report.estonianQ2Q3RelativeErrorReduction !== null &&
      Math.abs(report.estonianQ2Q3RelativeErrorReduction - 0.6) < 1e-9
  );
  assert.equal(report.erleGainDb, 6);
});

test('compareScorecards applies exact threshold boundaries and strict max gates', () => {
  const baseline = makeScorecard(
    baseMetrics({
      farErrorRateAtMinus18Db: 1,
      estonianQ2Q3ErrorRate: 1,
      singleTalkErleDb: 26,
    })
  );
  const boundaryPass = makeScorecard(
    baseMetrics({
      farErrorRateAtMinus18Db: 0.65,
      estonianQ2Q3ErrorRate: 0.85,
      singleTalkErleDb: 32,
      thaiFinalParticleRecallAtMinus12Db: 0.92,
      shortTurnDropRateAtMinus12Db: 0.019,
      shortTurnDropRateAtMinus18Db: 0.049,
      quietRoomEchoLeakRate: 0.0049,
      halfDuplexFallbackRate: 0,
      doubleTalkFirstWordSurvival: 0.9,
      localTierADuckingLatencyP50Ms: 40,
      localTierADuckingLatencyP95Ms: 79.9,
      gatheringF0ValidCoverage: 0.9,
      gatheringF0MaeHz: 2.99,
      gatheringGenderAccuracy: 0.95,
      dspDelayMs: 2.0,
      clientCpuMeanPct: 3.49,
    })
  );
  const passReport = compareScorecards(baseline, boundaryPass);
  assert.equal(passReport.verdict, 'SHIP');
  assert.deepEqual(passReport.summaryCounts, {
    passed: 21,
    failed: 0,
    na: 0,
  });
  assert.ok(
    passReport.farSideRelativeErrorReduction !== null &&
      Math.abs(passReport.farSideRelativeErrorReduction - 0.35) < 1e-9
  );
  assert.ok(
    passReport.estonianQ2Q3RelativeErrorReduction !== null &&
      Math.abs(passReport.estonianQ2Q3RelativeErrorReduction - 0.15) < 1e-9
  );
  assert.equal(passReport.erleGainDb, 6);

  const boundaryFail = makeScorecard(
    baseMetrics({
      farErrorRateAtMinus18Db: 0.66,
      estonianQ2Q3ErrorRate: 0.86,
      singleTalkErleDb: 32,
      shortTurnDropRateAtMinus12Db: 0.02,
      shortTurnDropRateAtMinus18Db: 0.05,
      quietRoomEchoLeakRate: 0.005,
      halfDuplexFallbackRate: 0.01,
      doubleTalkFirstWordSurvival: 0.89,
      localTierADuckingLatencyP50Ms: 40,
      localTierADuckingLatencyP95Ms: 80,
      gatheringF0ValidCoverage: 0.89,
      gatheringF0MaeHz: 3.0,
      gatheringGenderAccuracy: 0.94,
      dspDelayMs: 2.01,
      clientCpuMeanPct: 3.5,
    })
  );
  const failReport = compareScorecards(baseline, boundaryFail);
  assert.equal(failReport.verdict, 'BLOCK');
  const expectedFailIds = [
    'far_side_relative_error_reduction',
    'estonian_q2_q3_relative_error_reduction',
    'short_turn_drop_rate_minus12',
    'short_turn_drop_rate_minus18',
    'quiet_room_echo_leak_rate',
    'half_duplex_fallback_rate',
    'double_talk_first_word_survival',
    'local_tier_a_ducking_latency',
    'gathering_f0_coverage',
    'gathering_f0_mae',
    'gathering_gender_accuracy',
    'dsp_delay',
    'client_cpu',
  ];
  for (const id of expectedFailIds) {
    assert.equal(
      gateById(failReport.gates, id).status,
      'FAIL',
      `${id} should fail at boundary`
    );
  }
  assert.equal(
    gateById(failReport.gates, 'single_talk_erle').status,
    'PASS'
  );
  assert.equal(gateById(failReport.gates, 'erle_gain').status, 'PASS');
  assert.equal(
    gateById(failReport.gates, 'thai_final_particle_recall').status,
    'PASS'
  );
});

test('compareScorecards blocks on near-side, clean-speech, Thai devoicing, STT p95, and thermal regressions', () => {
  const baseline = makeScorecard(baseMetrics());
  const regressionCases: Array<{
    name: string;
    candidate: TabletopMetricsSummary;
    gateId: string;
  }> = [
    {
      name: 'near-side regression',
      candidate: baseMetrics({ nearErrorRateAt0Db: 0.1 }),
      gateId: 'near_side_error_rate',
    },
    {
      name: 'clean-speech regression',
      candidate: baseMetrics({ cleanSpeechErrorRate: 0.05 }),
      gateId: 'clean_speech_non_regression',
    },
    {
      name: 'Thai voiced-stop devoicing regression',
      candidate: baseMetrics({ thaiVoicedStopDevoicingRate: 0.1 }),
      gateId: 'thai_voiced_stop_devoicing',
    },
    {
      name: 'STT p95 latency regression',
      candidate: baseMetrics({ sttLatencyP95Ms: 650 }),
      gateId: 'stt_latency_p95_regression',
    },
    {
      name: 'fair thermal state',
      candidate: baseMetrics({
        worstThermalState: 'fair',
        nominalThermalRate: 0.5,
      }),
      gateId: 'client_thermal_state',
    },
    {
      name: 'incomplete nominal thermal rate',
      candidate: baseMetrics({
        worstThermalState: 'nominal',
        nominalThermalRate: 0.9,
      }),
      gateId: 'client_thermal_state',
    },
  ];

  for (const entry of regressionCases) {
    const report = compareScorecards(
      baseline,
      makeScorecard(entry.candidate)
    );
    assert.equal(
      gateById(report.gates, entry.gateId).status,
      'FAIL',
      `${entry.name} should fail`
    );
    assert.equal(report.verdict, 'BLOCK', `${entry.name} should block`);
  }

  const thermalMissing = compareScorecards(
    baseline,
    makeScorecard(
      baseMetrics({ worstThermalState: null, nominalThermalRate: null })
    )
  );
  assert.equal(
    gateById(thermalMissing.gates, 'client_thermal_state').status,
    'NA'
  );

  const noDevoicingBaseline = makeScorecard(
    baseMetrics({ thaiVoicedStopDevoicingRate: null })
  );
  const zeroDevoicing = compareScorecards(
    noDevoicingBaseline,
    makeScorecard(baseMetrics({ thaiVoicedStopDevoicingRate: 0 }))
  );
  assert.equal(
    gateById(zeroDevoicing.gates, 'thai_voiced_stop_devoicing').status,
    'PASS'
  );
  const positiveDevoicing = compareScorecards(
    noDevoicingBaseline,
    makeScorecard(baseMetrics({ thaiVoicedStopDevoicingRate: 0.2 }))
  );
  assert.equal(
    gateById(positiveDevoicing.gates, 'thai_voiced_stop_devoicing').status,
    'FAIL'
  );
});

test('evaluateRelativeGate resolves zero-baseline reductions without NA', () => {
  const zeroBaseline = makeScorecard(
    baseMetrics({
      farErrorRateAtMinus18Db: 0,
      estonianQ2Q3ErrorRate: 0,
      singleTalkErleDb: 28,
    })
  );
  const zeroCandidate = makeScorecard(
    baseMetrics({
      farErrorRateAtMinus18Db: 0,
      estonianQ2Q3ErrorRate: 0,
    })
  );
  const zeroReport = compareScorecards(zeroBaseline, zeroCandidate);
  const farGate = gateById(
    zeroReport.gates,
    'far_side_relative_error_reduction'
  );
  const estonianGate = gateById(
    zeroReport.gates,
    'estonian_q2_q3_relative_error_reduction'
  );
  assert.equal(farGate.status, 'PASS');
  assert.equal(farGate.deltaFormatted, '0.0% (baseline 0%)');
  assert.equal(estonianGate.status, 'PASS');
  assert.equal(estonianGate.deltaFormatted, '0.0% (baseline 0%)');
  assert.equal(zeroReport.verdict, 'SHIP');

  const regressedCandidate = makeScorecard(
    baseMetrics({
      farErrorRateAtMinus18Db: 0.2,
      estonianQ2Q3ErrorRate: 0.2,
    })
  );
  const regressedReport = compareScorecards(zeroBaseline, regressedCandidate);
  assert.equal(
    gateById(regressedReport.gates, 'far_side_relative_error_reduction').status,
    'FAIL'
  );
  assert.equal(
    gateById(
      regressedReport.gates,
      'estonian_q2_q3_relative_error_reduction'
    ).status,
    'FAIL'
  );
  assert.equal(regressedReport.verdict, 'BLOCK');
});

test('renderScorecardMarkdown includes metadata, verdict badge, and gate table', () => {
  const baseline = buildTabletopScorecard(makeBaselineReplay());
  const candidate = buildTabletopScorecard(
    makeCandidateReplay(),
    baseline
  );
  const markdown = renderScorecardMarkdown(candidate);
  assert.match(markdown, /# Khuu Tabletop Audio Scorecard/);
  assert.match(markdown, /Stage F Candidate/);
  assert.match(markdown, /1\.9\.134-f/);
  assert.match(markdown, /vpio_videoChat/);
  assert.match(markdown, /Verdict: SHIP/);
  assert.match(
    markdown,
    /\| Metric \| Baseline \| Candidate \| Delta \| Ship Gate \| Status \|/
  );
  assert.match(markdown, /Thai Final-Particle Recall \(-12 dB\)/);
  assert.match(markdown, /synthetic fixture/);
});

test('renderComparisonMarkdown includes both metadata headers and full A/B table', () => {
  const baseline = makeScorecard(
    baseMetrics({
      farErrorRateAtMinus18Db: 0.25,
      estonianQ2Q3ErrorRate: 0.25,
      singleTalkErleDb: 28,
    }),
    {
      stageLabel: 'Stage E Baseline',
      buildVersion: '1.9.128',
      aecBackend: 'vpio_voiceChat',
      sessionId: 'sess-baseline',
    }
  );
  const candidate = makeScorecard(baseMetrics(), {
    stageLabel: 'Stage F Candidate',
    buildVersion: '1.9.134-f',
    aecBackend: 'vpio_videoChat',
    sessionId: 'sess-candidate',
  });
  const report = compareScorecards(baseline, candidate);
  const markdown = renderComparisonMarkdown(report);
  assert.match(markdown, /# Khuu Tabletop A\/B Scorecard Comparison/);
  assert.match(markdown, /Stage E Baseline/);
  assert.match(markdown, /Stage F Candidate/);
  assert.match(markdown, /1\.9\.128/);
  assert.match(markdown, /1\.9\.134-f/);
  assert.match(markdown, /vpio_voiceChat/);
  assert.match(markdown, /vpio_videoChat/);
  assert.match(markdown, /Verdict: SHIP/);
  assert.match(markdown, /Far-Side Relative Error Reduction/);
  assert.match(markdown, /ERLE Gain/);
  assert.match(
    markdown,
    /\| Metric \| Baseline \| Candidate \| Delta \| Ship Gate \| Status \|/
  );
  assert.match(markdown, /Gathering YIN F0 Valid Coverage/);
  assert.match(markdown, /PASS/);
});
