import AVFoundation
import SwiftUI
import UIKit

private let invalidCodeThrottleSeconds: TimeInterval = 1.8

/// Camera QR code scanner for joining a native `khuu://walkie?room=XXXXXX` QR code,
/// a legacy pre-native http(s) invite URL (intentionally still parsed), or a bare
/// 6-character ASCII Walkie room code.
public struct QRScannerSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    public let onCodeScanned: (String) -> Void
    public let title: String
    public let hint: String
    public let invalidMessage: String
    public let cancelTitle: String
    public let permissionTitle: String
    public let permissionBody: String
    public let openSettingsTitle: String
    public let unavailableTitle: String
    public let expectedServerHost: String?
    public let hostMismatchWarning: ((String) -> String)?
    public let hapticsEnabled: Bool

    @State private var authStatus: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var isCameraRunning: Bool = false
    @State private var isCameraUnavailable: Bool = false
    @State private var invalidCodeMessage: String? = nil
    @State private var invalidBannerTask: Task<Void, Never>?

    public init(
        title: String = "Scan Walkie QR",
        hint: String = "Point camera at your partner's Khuu QR code",
        invalidMessage: String = "Not a Khuu room QR code",
        cancelTitle: String = "Cancel",
        permissionTitle: String = "Camera Access Needed",
        permissionBody: String = "Allow Camera access in Settings to scan your partner's Khuu QR code.",
        openSettingsTitle: String = "Open Settings",
        unavailableTitle: String = "Camera unavailable on this device",
        expectedServerHost: String? = nil,
        hostMismatchWarning: ((String) -> String)? = nil,
        hapticsEnabled: Bool = true,
        onCodeScanned: @escaping (String) -> Void
    ) {
        self.title = title
        self.hint = hint
        self.invalidMessage = invalidMessage
        self.cancelTitle = cancelTitle
        self.permissionTitle = permissionTitle
        self.permissionBody = permissionBody
        self.openSettingsTitle = openSettingsTitle
        self.unavailableTitle = unavailableTitle
        self.expectedServerHost = expectedServerHost?.lowercased()
        self.hostMismatchWarning = hostMismatchWarning
        self.hapticsEnabled = hapticsEnabled
        self.onCodeScanned = onCodeScanned
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()

                switch authStatus {
                case .authorized:
                    QRScannerRepresentable(
                        unavailableMessage: unavailableTitle,
                        expectedServerHost: expectedServerHost,
                        hostMismatchWarning: hostMismatchWarning,
                        isSceneActive: scenePhase == .active,
                        onDetected: { code in
                            if hapticsEnabled {
                                UINotificationFeedbackGenerator().notificationOccurred(.success)
                            }
                            onCodeScanned(code)
                        },
                        onInvalidCode: {
                            showBanner(invalidMessage)
                        },
                        onHostMismatch: { host in
                            showBanner(hostMismatchWarning?(host) ?? "This QR belongs to a different Khuu server (\(host)). Switch Server URL in Settings first.")
                        },
                        onCameraStateChange: { running, unavailable in
                            isCameraRunning = running
                            isCameraUnavailable = unavailable
                        }
                    )
                    .ignoresSafeArea(edges: .bottom)

                    if isCameraRunning && !isCameraUnavailable {
                        VStack(spacing: 10) {
                            Spacer()
                            if let invalidCodeMessage {
                                Text(invalidCodeMessage)
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(KhuuTheme.dangerRed.opacity(0.92), in: Capsule())
                                    .transition(.opacity)
                            }
                            Text(hint)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.white)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 10)
                                .background(.black.opacity(0.68), in: Capsule())
                                .padding(.bottom, 32)
                        }
                        .padding(.horizontal, 16)
                    }

                case .notDetermined:
                    ProgressView()
                        .tint(.white)

                case .denied, .restricted:
                    VStack(spacing: 16) {
                        Image(systemName: "camera.fill")
                            .font(.largeTitle)
                            .foregroundStyle(.white.opacity(0.75))
                        Text(permissionTitle)
                            .font(.headline.weight(.bold))
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.center)
                        Text(permissionBody)
                            .font(.subheadline)
                            .foregroundStyle(.white.opacity(0.8))
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 28)
                        Button {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        } label: {
                            Text(openSettingsTitle)
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 20)
                                .padding(.vertical, 12)
                                .background(KhuuTheme.tealFill(.light), in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(24)

                @unknown default:
                    Text(unavailableTitle)
                        .foregroundStyle(.white)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(cancelTitle) { dismiss() }
                }
            }
            .task {
                let status = AVCaptureDevice.authorizationStatus(for: .video)
                authStatus = status
                if status == .notDetermined {
                    let granted = await AVCaptureDevice.requestAccess(for: .video)
                    authStatus = granted ? .authorized : .denied
                }
            }
            .onChange(of: scenePhase) { _, newPhase in
                guard newPhase == .active else { return }
                authStatus = AVCaptureDevice.authorizationStatus(for: .video)
            }
            .onDisappear {
                invalidBannerTask?.cancel()
                invalidBannerTask = nil
            }
        }
    }

    private func showBanner(_ message: String) {
        invalidBannerTask?.cancel()
        invalidCodeMessage = message
        invalidBannerTask = Task {
            try? await Task.sleep(for: .seconds(2.4))
            guard !Task.isCancelled else { return }
            invalidCodeMessage = nil
        }
    }

    /// Extracts the server origin host from an http(s) QR URL (nil for bare codes / khuu:// links).
    nonisolated public static func extractServerHost(from raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.contains("://"),
              let comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return nil
        }
        return comps.host?.lowercased()
    }

    /// Extracts and validates a 6-character ASCII `A-Z0-9` Walkie room code from either:
    /// - A native `khuu://walkie?room=XXXXXX` deep link (preferred pairing format)
    /// - A legacy `http(s)://` URL containing both `mode=walkie` and `room=XXXXXX`
    /// - A bare 6-character ASCII `A-Z0-9` code
    /// Any other scheme, non-`walkie` `khuu://` host, missing `room` query value, or
    /// invalid room code is rejected. When multiple `room` query items are present,
    /// only the first one is validated and used.
    nonisolated public static func extractRoomCode(from raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if trimmed.contains("://") {
            guard let comps = URLComponents(string: trimmed),
                  let scheme = comps.scheme?.lowercased() else {
                return nil
            }
            let isKhuuScheme = (scheme == "khuu")
                && (comps.host?.lowercased() == "walkie")
            let isHttpWalkie = (scheme == "http" || scheme == "https")
                && (comps.queryItems?.contains(where: {
                    $0.name.lowercased() == "mode" && $0.value?.lowercased() == "walkie"
                }) == true)
            guard isKhuuScheme || isHttpWalkie else { return nil }

            guard let rawVal = comps.queryItems?.first(where: { $0.name.lowercased() == "room" })?.value else {
                return nil
            }
            return normalizedValidRoomCode(rawVal)
        }

        return normalizedValidRoomCode(trimmed)
    }

    nonisolated private static func normalizedValidRoomCode(_ raw: String) -> String? {
        let upper = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        return NearbyWalkieDiscovery.isValidRoomCode(upper) ? upper : nil
    }
}

private struct QRScannerRepresentable: UIViewControllerRepresentable {
    let unavailableMessage: String
    let expectedServerHost: String?
    let hostMismatchWarning: ((String) -> String)?
    let isSceneActive: Bool
    let onDetected: (String) -> Void
    let onInvalidCode: () -> Void
    let onHostMismatch: (String) -> Void
    let onCameraStateChange: (_ running: Bool, _ unavailable: Bool) -> Void

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let vc = QRScannerViewController()
        vc.unavailableMessage = unavailableMessage
        vc.expectedServerHost = expectedServerHost
        vc.hostMismatchWarning = hostMismatchWarning
        vc.isSceneActive = isSceneActive
        vc.onDetected = onDetected
        vc.onInvalidCode = onInvalidCode
        vc.onHostMismatch = onHostMismatch
        vc.onCameraStateChange = onCameraStateChange
        return vc
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {
        uiViewController.unavailableMessage = unavailableMessage
        uiViewController.expectedServerHost = expectedServerHost
        uiViewController.hostMismatchWarning = hostMismatchWarning
        uiViewController.onDetected = onDetected
        uiViewController.onInvalidCode = onInvalidCode
        uiViewController.onHostMismatch = onHostMismatch
        uiViewController.onCameraStateChange = onCameraStateChange
        uiViewController.setSceneActive(isSceneActive)
    }

    static func dismantleUIViewController(_ uiViewController: QRScannerViewController, coordinator: ()) {
        uiViewController.tearDownImmediately()
    }
}

private final class CaptureSessionBox: @unchecked Sendable {
    let session: AVCaptureSession

    init(_ session: AVCaptureSession) {
        self.session = session
    }
}

private final class CaptureSessionHolder: @unchecked Sendable {
    let session = AVCaptureSession()
    let queue = DispatchQueue(label: "ee.personal.khuu.qr-camera", qos: .userInitiated)
    var isConfigured = false

    func stopImmediately() {
        let box = CaptureSessionBox(session)
        queue.async {
            if box.session.isRunning {
                box.session.stopRunning()
            }
        }
    }

    /// Stops the session and clears the retained AVFoundation delegate so `QRScannerViewController`
    /// can deallocate instead of leaking through `session -> output -> delegate` on every sheet open.
    func tearDownImmediately() {
        let box = CaptureSessionBox(session)
        queue.async {
            // AVCaptureMetadataOutput retains its delegate; nil it before dropping the session.
            for output in box.session.outputs {
                if let metadataOutput = output as? AVCaptureMetadataOutput {
                    metadataOutput.setMetadataObjectsDelegate(nil, queue: nil)
                }
            }
            if box.session.isRunning {
                box.session.stopRunning()
            }
            box.session.beginConfiguration()
            for output in box.session.outputs {
                box.session.removeOutput(output)
            }
            for input in box.session.inputs {
                box.session.removeInput(input)
            }
            box.session.commitConfiguration()
        }
    }

    deinit {
        tearDownImmediately()
    }
}

private final class WeakScannerControllerBox: @unchecked Sendable {
    weak var controller: QRScannerViewController?
    init(_ controller: QRScannerViewController) {
        self.controller = controller
    }
}

private final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var unavailableMessage: String = "Camera unavailable on this device"
    var expectedServerHost: String?
    var hostMismatchWarning: ((String) -> String)?
    var onDetected: ((String) -> Void)?
    var onInvalidCode: (() -> Void)?
    var onHostMismatch: ((String) -> Void)?
    var onCameraStateChange: ((_ running: Bool, _ unavailable: Bool) -> Void)?

    private let holder = CaptureSessionHolder()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var didEmit = false
    private var lastInvalidAt: Date = .distantPast
    var isSceneActive: Bool = true

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let preview = AVCaptureVideoPreviewLayer(session: holder.session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        previewLayer = preview

        configureAndStartSession()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        updatePreviewRotation()
        guard !didEmit, isSceneActive else { return }
        startSessionOnQueue()
    }

    func setSceneActive(_ active: Bool) {
        guard active != isSceneActive else { return }
        isSceneActive = active
        if active && !didEmit {
            startSessionOnQueue()
        } else if !active {
            holder.stopImmediately()
            onCameraStateChange?(false, false)
        }
    }

    func tearDownImmediately() {
        holder.tearDownImmediately()
        onCameraStateChange?(false, false)
        onDetected = nil
        onInvalidCode = nil
        onHostMismatch = nil
        onCameraStateChange = nil
    }

    private func startSessionOnQueue() {
        let holder = self.holder
        let ownerBox = WeakScannerControllerBox(self)
        holder.queue.async {
            guard holder.isConfigured else { return }
            if !holder.session.isRunning {
                holder.session.startRunning()
            }
            let running = holder.session.isRunning
            Task { @MainActor in
                ownerBox.controller?.onCameraStateChange?(running, false)
            }
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
        updatePreviewRotation()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        tearDownImmediately()
    }

    private func configureAndStartSession() {
        let holder = self.holder
        let ownerBox = WeakScannerControllerBox(self)
        let shouldStart = isSceneActive && !didEmit
        holder.queue.async {
            let session = holder.session
            session.beginConfiguration()
            var configuredOK = false
            if let device = AVCaptureDevice.default(for: .video),
               let input = try? AVCaptureDeviceInput(device: device),
               session.canAddInput(input) {
                session.addInput(input)
                let output = AVCaptureMetadataOutput()
                if session.canAddOutput(output) {
                    session.addOutput(output)
                    if output.availableMetadataObjectTypes.contains(.qr) {
                        output.setMetadataObjectsDelegate(ownerBox.controller, queue: .main)
                        output.metadataObjectTypes = [.qr]
                        configuredOK = true
                    }
                }
            }
            session.commitConfiguration()
            holder.isConfigured = configuredOK

            if configuredOK {
                if shouldStart && !session.isRunning {
                    session.startRunning()
                }
                let running = session.isRunning
                Task { @MainActor in
                    ownerBox.controller?.updatePreviewRotation()
                    ownerBox.controller?.onCameraStateChange?(running, false)
                }
            } else {
                Task { @MainActor in
                    ownerBox.controller?.showUnavailableLabel()
                    ownerBox.controller?.onCameraStateChange?(false, true)
                }
            }
        }
    }

    private func updatePreviewRotation() {
        guard let connection = previewLayer?.connection else { return }
        let orientation = view.window?.windowScene?.effectiveGeometry.interfaceOrientation ?? .portrait
        let angle: CGFloat
        switch orientation {
        case .portrait: angle = 90
        case .landscapeRight: angle = 0
        case .portraitUpsideDown: angle = 270
        case .landscapeLeft: angle = 180
        default: angle = 90
        }
        if connection.isVideoRotationAngleSupported(angle) {
            connection.videoRotationAngle = angle
        }
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        let candidates = metadataObjects
            .compactMap { ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }
        guard !candidates.isEmpty else { return }
        // Delegate queue is `.main`; run directly without spawning redundant MainActor Task hops.
        MainActor.assumeIsolated {
            self.handleDetectedCodes(candidates)
        }
    }

    private func handleDetectedCodes(_ candidates: [String]) {
        guard !didEmit else { return }
        for str in candidates {
            if let parsed = QRScannerSheet.extractRoomCode(from: str) {
                if let expectedHost = expectedServerHost,
                   let scannedHost = QRScannerSheet.extractServerHost(from: str),
                   scannedHost != expectedHost {
                    if Date().timeIntervalSince(lastInvalidAt) > invalidCodeThrottleSeconds {
                        lastInvalidAt = Date()
                        onHostMismatch?(scannedHost)
                    }
                    return
                }
                didEmit = true
                holder.stopImmediately()
                onCameraStateChange?(false, false)
                onDetected?(parsed)
                return
            }
        }
        if Date().timeIntervalSince(lastInvalidAt) > invalidCodeThrottleSeconds {
            lastInvalidAt = Date()
            onInvalidCode?()
        }
    }

    private func showUnavailableLabel() {
        let label = UILabel()
        label.text = unavailableMessage
        label.textColor = .white
        label.textAlignment = .center
        label.numberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            label.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
            label.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
        ])
    }
}
