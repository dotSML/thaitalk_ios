import AVFoundation
import SwiftUI
import UIKit

/// Camera QR code scanner for joining a 6-character Walkie room code or deep-link URL.
public struct QRScannerSheet: View {
    @Environment(\.dismiss) private var dismiss
    public let onCodeScanned: (String) -> Void

    public init(onCodeScanned: @escaping (String) -> Void) {
        self.onCodeScanned = onCodeScanned
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                QRScannerRepresentable { raw in
                    if let parsed = Self.extractRoomCode(from: raw) {
                        onCodeScanned(parsed)
                    }
                }
                .ignoresSafeArea(edges: .bottom)

                VStack {
                    Spacer()
                    Text("Point camera at your partner's Khuu QR code")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                        .background(.black.opacity(0.65), in: Capsule())
                        .padding(.bottom, 32)
                }
            }
            .navigationTitle("Scan Walkie QR")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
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

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let vc = QRScannerViewController()
        vc.onDetected = onDetected
        return vc
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {}
}

private final class CaptureSessionBox: @unchecked Sendable {
    let session = AVCaptureSession()
}

private final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onDetected: ((String) -> Void)?
    private let sessionBox = CaptureSessionBox()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var didEmit = false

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
        didEmit = true
        onDetected?(str)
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
