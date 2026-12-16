import SwiftUI
import UIKit

/// Expandable developer diagnostics HUD matching the PWA's LiveDiagnosticsHud.
public struct LiveDiagnosticsHudView: View {
    public let diagnostics: LiveDiagnosticsState
    public let audioRoute: AudioRouteController
    public var onOpenDevSettings: (() -> Void)?

    @State private var expanded: Bool = false
    @State private var copiedSnapshot: Bool = false

    public init(
        diagnostics: LiveDiagnosticsState,
        audioRoute: AudioRouteController,
        onOpenDevSettings: (() -> Void)? = nil
    ) {
        self.diagnostics = diagnostics
        self.audioRoute = audioRoute
        self.onOpenDevSettings = onOpenDevSettings
    }

    private var stateDotColor: Color {
        if diagnostics.gateOpen { return Tw.emerald400 }
        if diagnostics.sessionModel != nil { return Tw.blue400 }
        return Tw.slate400
    }

    private var rmsRatio: Double {
        let floorVal = max(0.0005, diagnostics.noiseFloor)
        return min(1.0, max(0.05, diagnostics.frameRms / (floorVal * 6.0)))
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            // Collapsed bar
            HStack(spacing: 7) {
                Circle()
                    .fill(stateDotColor)
                    .frame(width: 7, height: 7)

                Text(diagnostics.sessionModel ?? "idle")
                    .fontWeight(.bold)
                    .lineLimit(1)

                if let reg = diagnostics.sttRegion {
                    Text(reg.uppercased())
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.white.opacity(0.14), in: Capsule())
                }

                Text(diagnostics.isFullDuplex ? "FD" : "HD")
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background((diagnostics.isFullDuplex ? Tw.emerald500 : Tw.amber500).opacity(0.28), in: Capsule())

                // Mini RMS meter
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.white.opacity(0.16))
                        Capsule()
                            .fill(diagnostics.gateOpen ? Tw.emerald400 : Tw.slate300)
                            .frame(width: geo.size.width * rmsRatio)
                    }
                }
                .frame(width: 34, height: 5)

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
                        .padding(4)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Copy diagnostics JSON")
                .sensoryFeedback(.success, trigger: copiedSnapshot)

                if let onOpenDevSettings {
                    Button(action: onOpenDevSettings) {
                        Image(systemName: "wrench.and.screwdriver")
                            .padding(4)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Open Developer Settings")
                }

                Button {
                    expanded.toggle()
                } label: {
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .padding(4)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(expanded ? "Collapse HUD" : "Expand HUD")
            }

            if expanded {
                Divider().overlay(Color.white.opacity(0.15))

                HStack(spacing: 10) {
                    Text("REG \(diagnostics.sttRegion ?? "—")")
                    Text("RECONN \(diagnostics.reconnectAttempts)")
                    Text("RTT \(diagnostics.wsRttMs.map { "\(Int($0))ms" } ?? "—")")
                    Text("AEC \(diagnostics.aecActive ? "ON" : "OFF")")
                }

                HStack(spacing: 10) {
                    Text(String(format: "RMS %.4f", diagnostics.frameRms))
                    Text(String(format: "FLR %.4f", diagnostics.noiseFloor))
                    Text("GATE \(diagnostics.gateOpen ? "OPEN" : "IDLE")")
                    Text("SHD \(diagnostics.shieldReason ?? "open")")
                }

                HStack(spacing: 10) {
                    Text(String(format: "SPCH %.2f", diagnostics.speechConfidence))
                    Text(String(format: "NOISE %.2f", diagnostics.rejectedNoiseConfidence))
                    Text("AMB \(diagnostics.isAmbientNoisy ? "NOISY" : "QUIET")")
                    if diagnostics.clippingRatio > 0.005 {
                        Text(String(format: "CLIP %.1f%%", diagnostics.clippingRatio * 100))
                            .foregroundStyle(Tw.rose300)
                    }
                }

                if let t = diagnostics.latestTurnTelemetry {
                    HStack(spacing: 10) {
                        Text("STT \(t.sttLagMs.map { "\(Int($0))" } ?? "—")")
                        Text("MT \(t.mtTtftMs.map { "\(Int($0))" } ?? "—")")
                        Text("TTS \(t.ttsFirstAudioMs.map { "\(Int($0))" } ?? "—")")
                        Text("RTF \(t.rtf.map { String(format: "%.2f", $0) } ?? "—")")
                        if t.shedLoad == true { Text("SHED").foregroundStyle(Tw.amber300) }
                    }
                }

                Text("ROUTE \(audioRoute.effectiveProfile.rawValue)\(diagnostics.dualRouteSplitActive ? " (SPLIT)" : "") · \(diagnostics.sampleRateHz / 1000)kHz · UND \(diagnostics.playbackUnderrunCount)")

                if !diagnostics.pendingServerRestartKeys.isEmpty {
                    Text("Restart pending: \(diagnostics.pendingServerRestartKeys.joined(separator: ", "))")
                        .foregroundStyle(Tw.amber300)
                }
            }
        }
        .font(.caption2.monospaced().weight(.medium))
        .foregroundStyle(.white)
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.black.opacity(0.80), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func copyJsonSnapshot() {
        struct Snapshot: Encodable {
            let model: String?
            let region: String?
            let rttMs: Double?
            let fullDuplex: Bool
            let aec: Bool
            let rms: Double
            let floor: Double
            let gateOpen: Bool
            let shield: String?
            let route: String
            let sampleRateHz: Int
            let reconnects: Int
            let underruns: Int
        }
        let snap = Snapshot(
            model: diagnostics.sessionModel,
            region: diagnostics.sttRegion,
            rttMs: diagnostics.wsRttMs,
            fullDuplex: diagnostics.isFullDuplex,
            aec: diagnostics.aecActive,
            rms: diagnostics.frameRms,
            floor: diagnostics.noiseFloor,
            gateOpen: diagnostics.gateOpen,
            shield: diagnostics.shieldReason,
            route: audioRoute.effectiveProfile.rawValue,
            sampleRateHz: diagnostics.sampleRateHz,
            reconnects: diagnostics.reconnectAttempts,
            underruns: diagnostics.playbackUnderrunCount
        )
        if let data = try? JSONEncoder().encode(snap),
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
