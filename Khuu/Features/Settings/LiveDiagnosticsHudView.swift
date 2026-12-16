import SwiftUI

/// Compact developer diagnostics overlay showing live RTT, RMS/noise floor, AEC, duplex, and E2E telemetry.
public struct LiveDiagnosticsHudView: View {
    public let diagnostics: LiveDiagnosticsState
    public let audioRoute: AudioRouteController

    public init(diagnostics: LiveDiagnosticsState, audioRoute: AudioRouteController) {
        self.diagnostics = diagnostics
        self.audioRoute = audioRoute
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Text("MODEL \(diagnostics.sessionModel ?? "—")")
                Text("RTT \(diagnostics.wsRttMs.map { "\(Int($0))ms" } ?? "—")")
                Text(diagnostics.isFullDuplex ? "FULL-DUPLEX" : "HALF-DUPLEX")
                Text("AEC \(diagnostics.aecActive ? "ON" : "OFF")")
            }
            HStack(spacing: 10) {
                Text(String(format: "RMS %.4f / FLR %.4f", diagnostics.frameRms, diagnostics.noiseFloor))
                Text("GATE \(diagnostics.gateOpen ? "OPEN" : "IDLE")")
                Text("SHIELD \(diagnostics.shieldReason ?? "open")")
            }
            HStack(spacing: 10) {
                Text("ROUTE \(audioRoute.effectiveProfile.rawValue)")
                Text("\(diagnostics.sampleRateHz / 1000)kHz")
                if let e2e = diagnostics.latestTurnTelemetry?.e2eMs {
                    Text("E2E \(Int(e2e))ms")
                }
            }
        }
        .font(.system(size: 10, weight: .medium, design: .monospaced))
        .foregroundStyle(.white)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.black.opacity(0.76), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
