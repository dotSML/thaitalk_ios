import AVFoundation
import SwiftUI
import UIKit

/// Camera QR code scanner for joining a 6-character Walkie room code or deep-link URL.
public struct QRScannerSheet: View {
    @Environment(\.dismiss) private var dismiss
    public let onCodeScanned: (String) -> Void
    public let title: String
    public let hint: String
    public let invalidMessage: String
    public let cancelTitle: String

    @State private var invalidCodeMessage: String? = nil

    public init(
        title: String = "Scan Walkie QR",
        hint: String = "Point camera at your partner's Khuu QR code",
        invalidMessage: String = "Not a Khuu room QR code",
        cancelTitle: String = "Cancel",
        onCodeScanned: @escaping (String) -> Void
    ) {
        self.title = title
        self.hint = hint
        self.invalidMessage = invalidMessage
        self.cancelTitle = cancelTitle
        self.onCodeScanned = onCodeScanned
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                QRScannerRepresentable(
                    onDetected: { code in
                        UINotificationFeedbackGenerator().notificationOccurred(.success)
                        onCodeScanned(code)
                    },
                    onInvalidCode: {
                        invalidCodeMessage = invalidMessage
                        Task {
                            try? await Task.sleep(for: .seconds(1.8))
                            invalidCodeMessage = nil
                        }
                    }
                )
                .ignoresSafeArea(edges: .bottom)

                VStack(spacing: 10) {
                    Spacer()
                    if let invalidCodeMessage {
                        Text(invalidCodeMessage)
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(KhuuTheme.dangerRed.opacity(0.9), in: Capsule())
                            .transition(.opacity)
                    }
                    Text(hint)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                        .background(.black.opacity(0.65), in: Capsule())
                        .padding(.bottom, 32)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(cancelTitle) { dismiss() }
                }
            }
        }
    }

    public static func extractRoomCode(from raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let comps = URLComponents(string: trimmed),
           let item = comps.queryItems?.first(where: { $0.name.lowercased() == "room" }),
           let val = item.value?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
           val.count == 6 {
            return val
        }
        let upper = trimmed.uppercased()
        if upper.count == 6, upper.allSatisfy({ $0.isLetter || $0.isNumber }) {
            return upper
        }
        return nil
    }
}

private struct QRScannerRepresentable: UIViewControllerRepresentable {
    let onDetected: (String) -> Void
    let onInvalidCode: () -> Void

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let vc = QRScannerViewController()
        vc.onDetected = onDetected
        vc.onInvalidCode = onInvalidCode
        return vc
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {}
}

private final class CaptureSessionBox: @unchecked Sendable {
    let session = AVCaptureSession()
}

private final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onDetected: ((String) -> Void)?
    var onInvalidCode: (() -> Void)?
    private let sessionBox = CaptureSessionBox()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var didEmit = false
    private var lastInvalidAt: Date = .distantPast

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let session = sessionBox.session
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else {
            showUnavailableLabel()
            return
        }
        session.addInput(input)

        let output = AVCaptureMetadataOutput()
        if session.canAddOutput(output) {
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)
            output.metadataObjectTypes = [.qr]
        }

        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        previewLayer = preview

        let box = sessionBox
        DispatchQueue.global(qos: .userInitiated).async {
            box.session.startRunning()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        let box = sessionBox
        DispatchQueue.global(qos: .userInitiated).async {
            if box.session.isRunning {
                box.session.stopRunning()
            }
        }
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let str = obj.stringValue else { return }
        Task { @MainActor [weak self] in
            self?.handleDetectedCode(str)
        }
    }

    private func handleDetectedCode(_ str: String) {
        guard !didEmit else { return }
        if let parsed = QRScannerSheet.extractRoomCode(from: str) {
            didEmit = true
            onDetected?(parsed)
        } else if Date().timeIntervalSince(lastInvalidAt) > 1.8 {
            lastInvalidAt = Date()
            onInvalidCode?()
        }
    }

    private func showUnavailableLabel() {
        let label = UILabel()
        label.text = "Camera unavailable on this device"
        label.textColor = .white
        label.textAlignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
    }
}
