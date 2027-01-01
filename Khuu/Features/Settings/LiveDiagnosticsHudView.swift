import KhuuCore
import SwiftUI
import UIKit

private let missingValue = "—"

/// Expandable developer diagnostics HUD.
public struct LiveDiagnosticsHudView: View {
    @Bindable public var vm: ConversationViewModel
    public let audioRoute: AudioRouteController
    public var onOpenDevSettings: (() -> Void)?

    @State private var expanded: Bool = false
    @State private var copiedSnapshot: Bool = false

    public init(
        vm: ConversationViewModel,
        onOpenDevSettings: (() -> Void)? = nil
    ) {
        self.vm = vm
        self.audioRoute = vm.audioRoute
        self.onOpenDevSettings = onOpenDevSettings
    }

    private var diagnostics: LiveDiagnosticsState { vm.sessionConnection.diagnostics }

    private var stateDotColor: Color {
        if diagnostics.gateOpen { return Tw.emerald400 }
        if diagnostics.sessionModel != nil { return KhuuTheme.templeGold }
        return Tw.slate400
    }

    private var rmsRatio: Double {
        let floorVal = max(0.0005, diagnostics.noiseFloor)
        return min(1.0, max(0.05, diagnostics.frameRms / (floorVal * 6.0)))
    }

    private var sharedAirPodsDiagSuffix: String {
        guard audioRoute.activeProfile == .sharedAirPods else { return "" }
        return audioRoute.isSharedAirPodsStereoReady ? " · STEREO" : " · MONO/HFP"
    }

    private struct Snapshot: Encodable {
        let model: String?
        let region: String?
        let rttMs: Double?
        let fullDuplex: Bool
        let aec: Bool
        let simultaneousActive: Bool
        let rms: Double
        let floor: Double
        let gateOpen: Bool
        let shield: String?
        let speechConfidence: Double
        let rejectedNoiseConfidence: Double
        let isAmbientNoisy: Bool
        let clippingRatio: Double
        let speakingRateWpm: Double?
        let route: String
        let outputChannels: Int
        let sharedAirPodsStereoReady: Bool
        let monoAudioEnabled: Bool
        let dualRouteSplitActive: Bool
        let isBluetoothRoute: Bool
        let narrowbandDetected: Bool
        let sampleRateHz: Int
        let hardwareTailMs: Int
        let reconnects: Int
        let underruns: Int
        let rtfShedding: Bool
        let pendingServerRestartKeys: [String]
        let lastHealthEvent: LiveHealthEvent?
        let latestTurnTelemetry: LiveTurnTelemetry?
        let guardrailRejectCount: Int
        let echoGateSuppressedMs: Double
        let agentTextActive: Bool
        let firstAudioLatencyMs: Double?
        let captionFlickerRate: Double
        let wsReconnectCount: Int
        let activeEngine: String?
        let engineSubMode: String?
        let isStreamStalled: Bool
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            collapsedBar

            if expanded {
                expandedDetails
            }
        }
        .font(.caption2.monospaced().weight(.medium))
        .foregroundStyle(.white)
        .padding(.horizontal, 10)
        .padding(.vertical, 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.black.opacity(0.84), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var collapsedBar: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(stateDotColor)
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)

            Text(diagnostics.sessionModel ?? "idle")
                .fontWeight(.bold)
                .lineLimit(1)

            if let stt = diagnostics.sttBackend {
                badge(
                    stt == LiveSttBackend.geminiTranscribeLive1.rawValue ? "GEMINI STT" : "SONIOX STT",
                    background: Color.white.opacity(0.14)
                )
            }

            if let reg = diagnostics.sttRegion {
                badge(reg.uppercased(), background: Color.white.opacity(0.14))
            }

            badge(
                diagnostics.isFullDuplex ? "FD" : "HD",
                background: (diagnostics.isFullDuplex ? Tw.emerald500 : Tw.amber500).opacity(0.28)
            )

            if diagnostics.simultaneousActive {
                badge("SIM", background: Tw.violet600.opacity(0.35))
            }

            miniRmsMeter

            if let e2e = diagnostics.latestTurnTelemetry?.e2eMs {
                Text("\(Int(e2e))ms")
                    .foregroundStyle(Tw.emerald300)
            }

            if let drop = diagnostics.latestTurnTelemetry?.dropReason, !drop.isEmpty {
                Text("DROP:\(drop)")
                    .foregroundStyle(.white)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Tw.rose600, in: Capsule())
            }

            Spacer(minLength: 2)

            Button {
                copyJsonSnapshot()
            } label: {
                Image(systemName: copiedSnapshot ? "checkmark" : "doc.on.doc")
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Copy diagnostics JSON")
            .sensoryFeedback(.success, trigger: copiedSnapshot) { _, _ in vm.settings.hapticsEnabled }

            if let onOpenDevSettings {
                Button(action: onOpenDevSettings) {
                    Image(systemName: "wrench.and.screwdriver")
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open Developer Settings")
            }

            Button {
                expanded.toggle()
            } label: {
                Image(systemName: expanded ? "chevron.up" : "chevron.down")
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(expanded ? "Collapse HUD" : "Expand HUD")
        }
    }

    private func badge(_ text: String, background: Color) -> some View {
        Text(text)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(background, in: Capsule())
    }

    private var miniRmsMeter: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.16))
                Capsule()
                    .fill(diagnostics.gateOpen ? Tw.emerald400 : Tw.slate300)
                    .frame(width: geo.size.width * rmsRatio)
            }
        }
        .frame(width: 34, height: 5)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var expandedDetails: some View {
        Divider().overlay(Color.white.opacity(0.15))

        FlowLayout(spacing: 10, alignment: .leading) {
            Text("STT \(diagnostics.sttBackend ?? "builtin")")
            Text("REG \(diagnostics.sttRegion ?? missingValue)")
            Text("RECONN \(diagnostics.reconnectAttempts)")
            Text("RTT \(diagnostics.wsRttMs.map { "\(Int($0))ms" } ?? missingValue)")
            Text("AEC \(diagnostics.aecActive ? "ON" : "OFF")")
            Text("SIM \(diagnostics.simultaneousActive ? "ON" : "OFF")")
        }

        FlowLayout(spacing: 10, alignment: .leading) {
            Text(String(format: "RMS %.4f", diagnostics.frameRms))
            Text(String(format: "FLR %.4f", diagnostics.noiseFloor))
            Text("GATE \(diagnostics.gateOpen ? "OPEN" : "IDLE")")
            Text("SHD \(diagnostics.shieldReason ?? "open")")
        }

        FlowLayout(spacing: 10, alignment: .leading) {
            Text(String(format: "SPCH %.2f", diagnostics.speechConfidence))
            Text(String(format: "NOISE %.2f", diagnostics.rejectedNoiseConfidence))
            Text("AMB \(diagnostics.isAmbientNoisy ? "NOISY" : "QUIET")")
            if diagnostics.clippingRatio > 0.005 {
                Text(String(format: "CLIP %.1f%%", diagnostics.clippingRatio * 100))
                    .foregroundStyle(Tw.rose300)
            }
        }

        if let t = diagnostics.latestTurnTelemetry {
            FlowLayout(spacing: 10, alignment: .leading) {
                Text("STT \(t.sttLagMs.map { "\(Int($0))" } ?? missingValue)")
                Text("MT \(t.mtTtftMs.map { "\(Int($0))" } ?? missingValue)")
                Text("TTS \(t.ttsFirstAudioMs.map { "\(Int($0))" } ?? missingValue)")
                Text("RTF \(t.rtf.map { String(format: "%.2f", $0) } ?? missingValue)")
                if t.shedLoad == true { Text("SHED").foregroundStyle(Tw.amber300) }
            }
        }

        FlowLayout(spacing: 10, alignment: .leading) {
            Text("ENG \(diagnostics.activeEngine ?? missingValue)")
            Text("MODE \(diagnostics.engineSubMode ?? missingValue)")
            Text("GRD \(diagnostics.guardrailRejectCount)")
            if let reason = diagnostics.lastGuardrailReason {
                Text("LAST \(reason)").foregroundStyle(Tw.amber300)
            }
        }

        FlowLayout(spacing: 10, alignment: .leading) {
            Text(String(format: "GATE_SUPP %.0fms", diagnostics.echoGateSuppressedMs))
            Text("AGENT \(diagnostics.agentTextActive ? "ON" : "OFF")")
            Text("TFA \(diagnostics.firstAudioLatencyMs.map { "\(Int($0))ms" } ?? missingValue)")
            Text(String(format: "FLICK %.1f%%", diagnostics.captionFlickerRate * 100))
            Text("WSRECON \(diagnostics.wsReconnectCount)")
            if diagnostics.isStreamStalled {
                Text("STALLED").foregroundStyle(Tw.rose300)
            }
        }

        Text("ROUTE \(audioRoute.effectiveProfile.rawValue)\(diagnostics.dualRouteSplitActive ? " (SPLIT)" : "") · \(audioRoute.outputChannelCount)ch\(sharedAirPodsDiagSuffix) · \(ServerConnectionSheet.formatSampleRate(diagnostics.sampleRateHz)) · UND \(diagnostics.playbackUnderrunCount)")
            .fixedSize(horizontal: false, vertical: true)

        if UIAccessibility.isMonoAudioEnabled {
            Text("MONO AUDIO ON — left/right merged into both ears")
                .foregroundStyle(Tw.rose300)
        }

        if !diagnostics.pendingServerRestartKeys.isEmpty {
            Text("Restart pending: \(diagnostics.pendingServerRestartKeys.joined(separator: ", "))")
                .foregroundStyle(Tw.amber300)
        }
    }

    private var snapshot: Snapshot {
        Snapshot(
            model: diagnostics.sessionModel,
            region: diagnostics.sttRegion,
            rttMs: diagnostics.wsRttMs,
            fullDuplex: diagnostics.isFullDuplex,
            aec: diagnostics.aecActive,
            simultaneousActive: diagnostics.simultaneousActive,
            rms: diagnostics.frameRms,
            floor: diagnostics.noiseFloor,
            gateOpen: diagnostics.gateOpen,
            shield: diagnostics.shieldReason,
            speechConfidence: diagnostics.speechConfidence,
            rejectedNoiseConfidence: diagnostics.rejectedNoiseConfidence,
            isAmbientNoisy: diagnostics.isAmbientNoisy,
            clippingRatio: diagnostics.clippingRatio,
            speakingRateWpm: diagnostics.speakingRateWpm,
            route: audioRoute.effectiveProfile.rawValue,
            outputChannels: audioRoute.outputChannelCount,
            sharedAirPodsStereoReady: audioRoute.isSharedAirPodsStereoReady,
            monoAudioEnabled: UIAccessibility.isMonoAudioEnabled,
            dualRouteSplitActive: diagnostics.dualRouteSplitActive,
            isBluetoothRoute: diagnostics.isBluetoothRoute,
            narrowbandDetected: diagnostics.narrowbandDetected,
            sampleRateHz: diagnostics.sampleRateHz,
            hardwareTailMs: audioRoute.outputLatencyMs,
            reconnects: diagnostics.reconnectAttempts,
            underruns: diagnostics.playbackUnderrunCount,
            rtfShedding: diagnostics.rtfShedding,
            pendingServerRestartKeys: diagnostics.pendingServerRestartKeys,
            lastHealthEvent: diagnostics.lastHealthEvent,
            latestTurnTelemetry: diagnostics.latestTurnTelemetry,
            guardrailRejectCount: diagnostics.guardrailRejectCount,
            echoGateSuppressedMs: diagnostics.echoGateSuppressedMs,
            agentTextActive: diagnostics.agentTextActive,
            firstAudioLatencyMs: diagnostics.firstAudioLatencyMs,
            captionFlickerRate: diagnostics.captionFlickerRate,
            wsReconnectCount: diagnostics.wsReconnectCount,
            activeEngine: diagnostics.activeEngine,
            engineSubMode: diagnostics.engineSubMode,
            isStreamStalled: diagnostics.isStreamStalled
        )
    }

    private func copyJsonSnapshot() {
        if let data = try? JSONEncoder().encode(snapshot),
           let str = String(data: data, encoding: .utf8) {
            UIPasteboard.general.string = str
            copiedSnapshot = true
            Task {
                try? await Task.sleep(for: .seconds(1.6))
                copiedSnapshot = false
            }
        }
    }
}
