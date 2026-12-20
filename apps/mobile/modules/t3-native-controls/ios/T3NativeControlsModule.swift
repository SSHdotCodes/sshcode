import AVFoundation
import CryptoKit
import ExpoModulesCore
import Security
import UIKit

// Expo Modules 2.0: plain members marked @JS are bound by the macro, while the
// views and main-queue presenters stay in definition(). Both are merged.
@ExpoModule("T3NativeControls")
public final class T3NativeControlsModule: Module {
  private let presentationSources = T3PresentationSources()
  private var videoPresentation: T3NativeVideoPresentation?
  private var filePresentation: T3NativeFilePresentation?
  private lazy var webSocketManager = T3WebSocketManager { [weak self] eventName, body in
    self?.sendEvent(eventName, body)
  }

  public func definition() -> ModuleDefinition {
    Events("wsOpen", "wsMessage", "wsError", "wsClose")

    Constants {
      if #available(iOS 26.0, *) {
        return [
          "supportsWorkspaceColumns": NSClassFromString("RNSSplitHostComponentView") != nil,
        ]
      }
      return ["supportsWorkspaceColumns": false]
    }
    View(T3LayoutMetricsView.self) {
      ViewName("LayoutMetrics")
      Events("onMetricsChange")
    }

    View(T3VerticalBarView.self) {
      ViewName("VerticalBar")
      Events("onBarChange")
    }

    AsyncFunction("generateDpopKey") { () -> Data in
      T3DpopKeys.generate()
    }

    AsyncFunction("dpopKeyMatches") { (privateKey: Data, publicKey: Data) -> Bool in
      try T3DpopKeys.matches(privateKey: privateKey, publicKey: publicKey)
    }

    AsyncFunction("signDpop") { (privateKey: Data, signingInput: Data) -> Data in
      try T3DpopKeys.sign(privateKey: privateKey, signingInput: signingInput)
    }

    // On the JS thread: a launch connect signs before the UI modules load. P-256 is well under 1 ms.
    Function("dpopKeyMatchesSync") { (privateKey: Data, publicKey: Data) -> Bool in
      try T3DpopKeys.matches(privateKey: privateKey, publicKey: publicKey)
    }

    Function("signDpopSync") { (privateKey: Data, signingInput: Data) -> Data in
      try T3DpopKeys.sign(privateKey: privateKey, signingInput: signingInput)
    }

    Function("launchURLNow") { () -> String? in
      T3LaunchState.shared.launchURLNow()
    }

    Function("isProtectedDataAvailableSync") { () -> Bool in
      T3LaunchState.shared.isProtectedDataAvailableSync()
    }

    AsyncFunction("refreshBuildExpiryWarning") { () async -> String in
      await T3BuildExpiryWarning.shared.refresh()
    }

    Function("wsConnect") { (url: URL, protocols: [String]) -> Int in
      T3EarlySocket.shared.markJsActive()
      return self.webSocketManager.startTask(url: url, protocols: protocols, headers: [:])
    }

    // The credential rides in the upgrade headers, so the app skips a ticket request.
    Function("wsConnectWithHeaders") { (url: URL, protocols: [String], headers: [String: String]) -> Int in
      T3EarlySocket.shared.markJsActive()
      return self.webSocketManager.startTask(url: url, protocols: protocols, headers: headers)
    }

    Function("wsHasMatchingEarlySocket") { (url: String, protocols: [String], authorization: String?) -> Bool in
      T3EarlySocket.shared.hasMatchingEarlySocket(url: url, protocols: protocols, authorization: authorization)
    }

    Function("wsClaimEarlyConnection") { (url: String, protocols: [String], headers: [String: String]) -> [String: Any]? in
      self.webSocketManager.claimEarly(url: url, protocols: protocols, headers: headers)
    }

    Function("wsEarlyConnectionStatus") { () -> [String: Any] in
      T3EarlySocket.shared.status()
    }

    Function("wsSetLaunchHint") { (hint: String) in
      T3EarlySocket.saveHint(hint)
    }

    Function("wsForgetLaunchHint") { (environmentId: String) in
      T3EarlySocket.forgetHint(environmentId: environmentId)
    }

    Function("wsSendText") { (id: Int, text: String) in
      self.webSocketManager.sendText(id: id, text: text)
    }

    Function("wsSendBinary") { (id: Int, bytes: Uint8Array) in
      self.webSocketManager.sendBinary(id: id, bytes: bytes)
    }

    Function("wsClose") { (id: Int, code: Int, reason: String) in
      self.webSocketManager.close(id: id, code: code, reason: reason)
    }

    AsyncFunction("presentVideo") { (url: URL, title: String, sourceIdentifier: String, identifier: String, promise: Promise) in
      try self.presentVideo(
        url: url,
        title: title,
        sourceIdentifier: sourceIdentifier,
        identifier: identifier,
        promise: promise
      )
    }.runOnQueue(.main)

    AsyncFunction("presentFile") { (url: URL, title: String, sourceIdentifier: String, identifier: String, promise: Promise) in
      try self.presentFile(url: url, title: title, sourceIdentifier: sourceIdentifier,
                           identifier: identifier, promise: promise)
    }.runOnQueue(.main)

    AsyncFunction("presentFiles") { (urls: [URL], titles: [String], selectedIndex: Int, identifier: String, promise: Promise) in
      guard !urls.isEmpty, urls.count == titles.count, urls.indices.contains(selectedIndex) else {
        throw URLError(.badURL)
      }
      let file = try self.makeFilePresentation(sourceIdentifier: "", identifier: identifier, promise: promise)
      guard let presenter = self.appContext?.utilities?.currentViewController() else {
        file.dismiss()
        return
      }
      file.present(urls: urls, titles: titles, selectedIndex: selectedIndex, from: presenter)
    }.runOnQueue(.main)

    OnDestroy {
      self.webSocketManager.invalidate()
      let presentation = self.videoPresentation
      let file = self.filePresentation
      DispatchQueue.main.async {
        presentation?.dismiss()
        file?.dismiss()
      }
    }

    View(T3PresentationSourceView.self) {
      ViewName("PresentationSource")
      Prop("identifier") { (view: T3PresentationSourceView, identifier: String) in
        view.sources = self.presentationSources
        view.identifier = identifier
      }
    }

    View(T3FrostedCutoutView.self) {
      ViewName("FrostedCutout")
      Prop("cutoutTop") { (view: T3FrostedCutoutView, value: Double) in view.cutoutTop = CGFloat(value) }
      Prop("cutoutWidth") { (view: T3FrostedCutoutView, value: Double) in view.cutoutWidth = CGFloat(value) }
      Prop("cutoutHeight") { (view: T3FrostedCutoutView, value: Double) in view.cutoutHeight = CGFloat(value) }
      Prop("cutoutRadius") { (view: T3FrostedCutoutView, value: Double) in view.cutoutRadius = CGFloat(value) }
      Prop("appearance") { (view: T3FrostedCutoutView, value: String) in view.appearance = value }
    }

    View(T3ContextSheetSizeView.self) {
      ViewName("ContextSheetSize")
      Prop("contentHeight") { (view: T3ContextSheetSizeView, height: Double) in
        view.contentHeight = CGFloat(height)
      }
    }

    AsyncFunction("shareFileFromSource") { (url: URL, title: String, identifier: String, promise: Promise) in
      try self.shareFile(url: url, title: title, sourceIdentifier: identifier, promise: promise)
    }.runOnQueue(.main)

    AsyncFunction("saveImageToPhotos") { (url: URL, promise: Promise) in
      Task {
        do {
          try await T3PhotoLibrarySave.saveImage(at: url)
          promise.resolve(nil)
        } catch {
          promise.reject(error)
        }
      }
    }

    AsyncFunction("saveVideoToPhotos") { (url: URL, promise: Promise) in
      Task {
        do {
          try await T3PhotoLibrarySave.saveVideo(at: url)
          promise.resolve(nil)
        } catch {
          promise.reject(error)
        }
      }
    }

    AsyncFunction("exportAttachmentVideo") { (url: URL, preset: String, promise: Promise) in
      Task {
        do {
          let result = try await exportAttachmentVideo(from: url, preset: preset)
          promise.resolve(result)
        } catch {
          promise.reject(error)
        }
      }
    }
  }

  // Bedside screen: charging or full counts. The simulator reports .unknown,
  // which reads as not charging. Monitoring stays on once the screen asks.
  @JS
  @MainActor
  func isCharging() async -> Bool {
    let device = UIDevice.current
    device.isBatteryMonitoringEnabled = true
    return device.batteryState == .charging || device.batteryState == .full
  }

  // The chat list's working glow rests while Low Power Mode is on. Read again whenever the app
  // comes to the front, which is where the switch is changed.
  @JS
  func isLowPowerModeEnabled() -> Bool {
    ProcessInfo.processInfo.isLowPowerModeEnabled
  }

  // Same name as the Android function; honors the iOS 24-Hour Time switch.
  @JS
  func is24HourFormat() -> Bool {
    let format = DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: .current) ?? ""
    return !format.contains("a")
  }

  // UIKit presenters are main-actor isolated rather than run on the JS thread
  // the macro would otherwise pick.
  @JS
  @MainActor
  func dismissVideo(identifier: String) async {
    dismissVideoPresentation(identifier: identifier)
  }

  // expo-video activates the session for inline playback but never deactivates
  // it. Any other category or mode means another feature (recording) owns it.
  @JS
  @MainActor
  func releaseVideoAudioSession() async {
    // The fullscreen presentation releases the session in its own teardown.
    guard videoPresentation == nil else { return }
    let session = AVAudioSession.sharedInstance()
    guard session.category == .playback, session.mode == .moviePlayback else { return }
    try? session.setActive(false, options: [.notifyOthersOnDeactivation])
  }

  @JS
  @MainActor
  func dismissFile(identifier: String) async {
    dismissFilePresentation(identifier: identifier)
  }

  // Rotates the interface without Simulator menu UI scripting, which CI
  // runners cannot perform (osascript is denied Accessibility access there).
  @JS
  @MainActor
  func applyShowcaseOrientation(orientation: String) async {
    let mask: UIInterfaceOrientationMask = orientation == "landscape" ? .landscapeRight : .portrait
    for case let windowScene as UIWindowScene in UIApplication.shared.connectedScenes {
      windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { error in
        NSLog("T3NativeControls applyShowcaseOrientation(\(orientation)) failed: \(error)")
      }
      for window in windowScene.windows {
        window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
      }
    }
  }

  // The geometry request above can fail transiently (for example before the
  // scene is foreground-active), so callers poll this until it settles.
  // Screen bounds — not the scene's interface orientation — decide the
  // answer because they match the captured framebuffer: with iPadOS
  // windowing active, a floating landscape window still reports a portrait
  // screen, and screenshots would come out portrait.
  @JS
  @MainActor
  func getInterfaceOrientation() async -> String {
    guard
      let windowScene = UIApplication.shared.connectedScenes
        .compactMap({ $0 as? UIWindowScene })
        .first
    else {
      return "unknown"
    }
    let bounds = windowScene.screen.coordinateSpace.bounds
    return bounds.width > bounds.height ? "landscape" : "portrait"
  }

  @JS
  @MainActor
  func isProtectedDataAvailable() async -> Bool {
    UIApplication.shared.isProtectedDataAvailable
  }

  private func launchArgument(_ flag: String) -> String? {
    let arguments = ProcessInfo.processInfo.arguments
    guard
      let flagIndex = arguments.firstIndex(of: flag),
      arguments.indices.contains(flagIndex + 1)
    else {
      return nil
    }
    return arguments[flagIndex + 1]
  }

  @JS
  func getShowcasePairingUrl() -> String? {
    launchArgument("--showcasePairingUrl")
  }

  @JS
  func getShowcaseScene() -> String? {
    let scenePath = NSHomeDirectory() + "/Library/Caches/T3ShowcaseScene"
    if let storedScene = try? String(contentsOfFile: scenePath, encoding: .utf8)
      .trimmingCharacters(in: .whitespacesAndNewlines), !storedScene.isEmpty {
      return storedScene
    }
    return launchArgument("--showcaseScene")
  }

  // The palette is fixed for the whole capture, so it only ever arrives as a
  // launch argument — unlike the scene, which the runner rewrites in place.
  @JS
  func getShowcaseTheme() -> String? {
    launchArgument("--showcaseTheme")
  }

  @JS
  func getShowcaseOrientation() -> String? {
    launchArgument("--showcaseOrientation")
  }

  @JS
  func prepareShowcaseCapture() {
    for itemClass in [kSecClassGenericPassword, kSecClassInternetPassword] {
      SecItemDelete([kSecClass as String: itemClass] as CFDictionary)
    }
  }

  @JS(.concurrent)
  func markShowcaseReady(scene: String) async {
    let readyPath = NSHomeDirectory() + "/Library/Caches/T3ShowcaseReadyScene"
    try? scene.write(toFile: readyPath, atomically: true, encoding: .utf8)
  }

  private func presentVideo(url: URL, title: String, sourceIdentifier: String, identifier: String, promise: Promise) throws {
    let isPlayableURL = url.isFileURL
      ? FileManager.default.isReadableFile(atPath: url.path)
      : (["https", "http"].contains(url.scheme?.lowercased() ?? "") && url.host != nil)
    guard videoPresentation == nil, filePresentation == nil,
      let presenter = appContext?.utilities?.currentViewController(),
      isPlayableURL
    else {
      throw NSError(
        domain: "T3NativeVideo",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "The video preview is no longer available."]
      )
    }
    let presentation = T3NativeVideoPresentation(identifier: identifier, url: url, title: title) { [weak self] error in
      self?.videoPresentation = nil
      if let error { promise.reject(error) } else { promise.resolve(nil) }
    }
    videoPresentation = presentation
    presentation.present(from: presenter, sources: presentationSources, sourceIdentifier: sourceIdentifier)
  }

  private func dismissVideoPresentation(identifier: String) {
    if videoPresentation?.identifier == identifier { videoPresentation?.dismiss() }
  }

  private func makeFilePresentation(sourceIdentifier: String, identifier: String,
                                    promise: Promise) throws -> T3NativeFilePresentation {
    guard filePresentation == nil, videoPresentation == nil,
      appContext?.utilities?.currentViewController() != nil
    else { throw URLError(.cannotLoadFromNetwork) }
    let file = T3NativeFilePresentation(identifier: identifier, sources: presentationSources,
                                        sourceIdentifier: sourceIdentifier) { [weak self] error in
      self?.filePresentation = nil
      if let error { promise.reject(error) } else { promise.resolve(nil) }
    }
    filePresentation = file
    return file
  }

  private func presentFile(url: URL, title: String, sourceIdentifier: String,
                           identifier: String, promise: Promise) throws {
    let file = try makeFilePresentation(sourceIdentifier: sourceIdentifier, identifier: identifier, promise: promise)
    guard let presenter = appContext?.utilities?.currentViewController() else { file.dismiss(); return }
    file.present(url: url, title: title, from: presenter)
  }

  private func dismissFilePresentation(identifier: String) {
    if filePresentation?.identifier == identifier { filePresentation?.dismiss() }
  }

  private func shareFile(url: URL, title: String, sourceIdentifier: String, promise: Promise) throws {
    guard let presenter = appContext?.utilities?.currentViewController() else {
      throw NSError(
        domain: "T3NativePresentation",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "The presenting screen is no longer open."]
      )
    }
    try presentFileShare(
      url: url,
      title: title,
      source: presentationSources.view(for: sourceIdentifier),
      presenter: presenter,
      promise: promise
    )
  }
}

private func exportAttachmentVideo(from source: URL, preset: String) async throws -> [String: Any] {
  let presetName: String
  switch preset {
  case "hevc1080": presetName = AVAssetExportPresetHEVC1920x1080
  case "h264720": presetName = AVAssetExportPreset1280x720
  case "h264480": presetName = AVAssetExportPreset640x480
  default: throw CocoaError(.featureUnsupported)
  }
  guard source.isFileURL else { throw URLError(.badURL) }
  let scopedAccess = source.startAccessingSecurityScopedResource()
  defer { if scopedAccess { source.stopAccessingSecurityScopedResource() } }

  let asset = AVURLAsset(url: source)
  guard let session = AVAssetExportSession(asset: asset, presetName: presetName),
    session.supportedFileTypes.contains(.mp4)
  else { throw CocoaError(.featureUnsupported) }
  let audioTracks = try await asset.loadTracks(withMediaType: .audio)
  let duration = (try await asset.load(.duration)).seconds
  let files = FileManager.default
  let cache = try files.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    .appendingPathComponent("t3-composer-video-exports", isDirectory: true)
  try files.createDirectory(at: cache, withIntermediateDirectories: true)
  let output = cache.appendingPathComponent("\(UUID().uuidString).mp4")
  var keepOutput = false
  defer { if !keepOutput { try? files.removeItem(at: output) } }

  // Export the full asset with AAC audio. A file-length limit can end an export
  // early, so the caller measures each complete result before accepting it.
  session.outputURL = output
  session.outputFileType = .mp4
  await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
    session.exportAsynchronously { continuation.resume() }
  }
  guard session.status == .completed else { throw session.error ?? CocoaError(.fileWriteUnknown) }

  let exportedAsset = AVURLAsset(url: output)
  if !audioTracks.isEmpty, (try await exportedAsset.loadTracks(withMediaType: .audio)).isEmpty {
    throw CocoaError(.fileReadCorruptFile)
  }
  guard let size = try output.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0 else {
    throw CocoaError(.fileReadCorruptFile)
  }
  keepOutput = true
  return [
    "uri": output.absoluteString,
    "sizeBytes": size,
    "durationSeconds": duration.isFinite ? duration : 0,
  ]
}

/// P-256 keys for DPoP proofs, as 32-byte private scalars and 65-byte uncompressed public points.
private enum T3DpopKeys {
  /// The private scalar followed by the public point.
  static func generate() -> Data {
    let key = P256.Signing.PrivateKey()
    return key.rawRepresentation + key.publicKey.x963Representation
  }

  static func matches(privateKey: Data, publicKey: Data) throws -> Bool {
    try P256.Signing.PrivateKey(rawRepresentation: privateKey).publicKey.x963Representation == publicKey
  }

  /// ES256 over the JWS signing input, as the raw `r‖s` pair JWS uses.
  static func sign(privateKey: Data, signingInput: Data) throws -> Data {
    try P256.Signing.PrivateKey(rawRepresentation: privateKey).signature(for: signingInput).rawRepresentation
  }
}

private final class T3WebSocketConnection {
  let id: Int
  var task: URLSessionWebSocketTask?
  var finished = false
  var requestedCloseCode: Int?
  var failure: String?

  init(id: Int) {
    self.id = id
  }
}

/// URLSession-backed WebSocket manager hosted on `T3NativeControls` so iOS gets
/// permessage-deflate, upgrade headers with HTTP refusal status, and `T3EarlySocket` claim
/// without adding a new pod or `.swift` file.
private final class T3WebSocketManager: @unchecked Sendable {
  private var connections: [Int: T3WebSocketConnection] = [:]
  private var nextId = 1
  private let lock = NSLock()
  private var session: URLSession?
  private let emitEvent: (String, [String: Any?]) -> Void
  private let delegateQueue: OperationQueue = {
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    return queue
  }()

  init(emitEvent: @escaping (String, [String: Any?]) -> Void) {
    self.emitEvent = emitEvent
  }

  func startTask(url: URL, protocols: [String], headers: [String: String]) -> Int {
    let connection = withLock { () -> T3WebSocketConnection in
      let connection = T3WebSocketConnection(id: nextId)
      nextId += 1
      connections[connection.id] = connection
      return connection
    }
    let session = withLock { () -> URLSession in
      if let existing = self.session { return existing }
      let created = makeSession()
      self.session = created
      return created
    }
    let task: URLSessionWebSocketTask
    if headers.isEmpty {
      task = protocols.isEmpty
        ? session.webSocketTask(with: url)
        : session.webSocketTask(with: url, protocols: protocols)
    } else {
      // A request-based task takes its subprotocols from this header, as Apple documents.
      var request = URLRequest(url: url)
      for (name, value) in headers {
        request.setValue(value, forHTTPHeaderField: name)
      }
      if !protocols.isEmpty {
        request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
      }
      task = session.webSocketTask(with: request)
    }
    task.maximumMessageSize = 128 * 1024 * 1024
    withLock { connection.task = task }
    task.resume()
    receive(on: connection, task: task)
    return connection.id
  }

  func claimEarly(url: String, protocols: [String], headers: [String: String]) -> [String: Any]? {
    // A DPoP proof differs on each mint, so the credential is the access token in this header.
    let authorization = headers.first { $0.key.lowercased() == "authorization" }?.value
    let connection = withLock { () -> T3WebSocketConnection in
      let connection = T3WebSocketConnection(id: nextId)
      nextId += 1
      connections[connection.id] = connection
      return connection
    }
    guard let snapshot = T3EarlySocket.shared.claim(
      url: url,
      protocols: protocols,
      authorization: authorization,
      sink: { [weak self] event in
        guard let self else { return }
        switch event {
        case .open:
          self.didOpen(connection: connection)
        case .message(.string(let text)):
          self.emitEvent("wsMessage", ["id": connection.id, "text": text])
        case .message(.data(let data)):
          self.emitEvent("wsMessage", ["id": connection.id, "data": data])
        case .message:
          break
        case .receiveFailed(let task, let error):
          self.fail(connection, task: task, error: error)
        case .closed(let code, let reason):
          self.didClose(connection: connection, code: code, reason: reason)
        case .completed(let task, let error):
          self.didComplete(connection: connection, task: task, error: error)
        }
      }
    ) else {
      withLock { _ = connections.removeValue(forKey: connection.id) }
      return nil
    }
    withLock {
      if snapshot.alreadyClosed {
        connection.finished = true
        connections.removeValue(forKey: connection.id)
      } else if !connection.finished {
        connection.task = snapshot.task
      }
    }
    var result: [String: Any] = [
      "id": connection.id,
      "alreadyOpen": snapshot.alreadyOpen,
      "alreadyClosed": snapshot.alreadyClosed,
      "sentBootstrapFrames": snapshot.sentBootstrapFrames,
      "sentBootstrapFramePayloads": snapshot.sentBootstrapFramePayloads,
      "bufferedMessages": snapshot.bufferedMessages.map(\.dictionary),
      "bufferOverflowed": snapshot.bufferOverflowed,
    ]
    if let closeCode = snapshot.closeCode {
      result["closeCode"] = closeCode
    }
    if let closeReason = snapshot.closeReason {
      result["closeReason"] = closeReason
    }
    return result
  }

  func sendText(id: Int, text: String) {
    guard let connection = connection(id), let task = withLock({ connection.task }) else { return }
    task.send(.string(text)) { [weak self] error in
      if let error { self?.fail(connection, task: task, error: error) }
    }
  }

  func sendBinary(id: Int, bytes: Uint8Array) {
    guard let connection = connection(id), let task = withLock({ connection.task }) else { return }
    let data = Data(bytes: bytes.rawPointer, count: bytes.byteLength)
    task.send(.data(data)) { [weak self] error in
      if let error { self?.fail(connection, task: task, error: error) }
    }
  }

  func close(id: Int, code: Int, reason: String) {
    guard let connection = connection(id) else { return }
    let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code)
      .flatMap { $0 == .invalid ? nil : $0 } ?? .normalClosure
    let task = withLock { () -> URLSessionWebSocketTask? in
      connection.requestedCloseCode = closeCode.rawValue
      return connection.task
    }
    task?.cancel(with: closeCode, reason: reason.isEmpty ? nil : reason.data(using: .utf8))
  }

  func invalidate() {
    let (tasks, existingSession) = withLock { () -> ([URLSessionWebSocketTask], URLSession?) in
      let tasks = connections.values.compactMap(\.task)
      connections.removeAll()
      let existingSession = session
      session = nil
      return (tasks, existingSession)
    }
    tasks.forEach { $0.cancel() }
    T3EarlySocket.shared.invalidateOnModuleDestroy()
    existingSession?.invalidateAndCancel()
  }

  private func makeSession() -> URLSession {
    let configuration = URLSessionConfiguration.default
    // Dev clients register URLProtocol classes that intercept the upgrade and drop the socket.
    configuration.protocolClasses = []
    return URLSession(
      configuration: configuration,
      delegate: T3WebSocketSessionDelegate(manager: self),
      delegateQueue: delegateQueue
    )
  }

  private func connection(_ id: Int) -> T3WebSocketConnection? {
    withLock { connections[id] }
  }

  private func connection(for task: URLSessionTask) -> T3WebSocketConnection? {
    withLock { connections.values.first { $0.task === task } }
  }

  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  private func receive(on connection: T3WebSocketConnection, task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(.string(let text)):
        self.emitEvent("wsMessage", ["id": connection.id, "text": text])
        self.receive(on: connection, task: task)
      case .success(.data(let data)):
        self.emitEvent("wsMessage", ["id": connection.id, "data": data])
        self.receive(on: connection, task: task)
      case .success:
        self.receive(on: connection, task: task)
      case .failure(let error):
        self.fail(connection, task: task, error: error)
      }
    }
  }

  /// Every ending is reported once, from the delegate. A receive or send failure on a task that is
  /// still running gets no delegate callback until it is cancelled.
  private func fail(_ connection: T3WebSocketConnection, task: URLSessionWebSocketTask, error: Error) {
    let live = withLock { () -> Bool in
      guard !connection.finished else { return false }
      if connection.failure == nil { connection.failure = error.localizedDescription }
      return true
    }
    guard live, task.state == .running else { return }
    task.cancel()
  }

  fileprivate func didOpen(task: URLSessionWebSocketTask) {
    guard let connection = connection(for: task) else { return }
    didOpen(connection: connection)
  }

  private func didOpen(connection: T3WebSocketConnection) {
    emitEvent("wsOpen", ["id": connection.id])
  }

  fileprivate func didClose(task: URLSessionWebSocketTask, code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    guard let connection = connection(for: task) else { return }
    didClose(connection: connection, code: code, reason: reason)
  }

  private func didClose(connection: T3WebSocketConnection, code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    finish(connection, code: code.rawValue, reason: reason.flatMap { String(data: $0, encoding: .utf8) } ?? "", clean: true)
  }

  fileprivate func didComplete(task: URLSessionTask, error: Error?) {
    guard let connection = connection(for: task) else { return }
    didComplete(connection: connection, task: task, error: error)
  }

  private func didComplete(connection: T3WebSocketConnection, task: URLSessionTask?, error: Error?) {
    let (requested, failure) = withLock { (connection.requestedCloseCode, connection.failure) }
    if requested == nil, let message = failure ?? error?.localizedDescription {
      // A refused upgrade keeps the server's answer, so the app can tell it from a network failure.
      if let status = (task?.response as? HTTPURLResponse)?.statusCode, status != 101 {
        emitEvent("wsError", ["id": connection.id, "message": message, "status": status])
      } else {
        emitEvent("wsError", ["id": connection.id, "message": message])
      }
    }
    finish(connection, code: requested ?? (error == nil && failure == nil ? 1005 : 1006), reason: "", clean: requested != nil)
  }

  private func finish(_ connection: T3WebSocketConnection, code: Int, reason: String, clean: Bool) {
    let first = withLock { () -> Bool in
      if connection.finished { return false }
      connection.finished = true
      connections.removeValue(forKey: connection.id)
      return true
    }
    guard first else { return }
    emitEvent("wsClose", ["id": connection.id, "code": code, "reason": reason, "wasClean": clean])
  }
}

private final class T3WebSocketSessionDelegate: NSObject, URLSessionWebSocketDelegate {
  weak var manager: T3WebSocketManager?

  init(manager: T3WebSocketManager) {
    self.manager = manager
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    manager?.didOpen(task: webSocketTask)
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    manager?.didClose(task: webSocketTask, code: closeCode, reason: reason)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    manager?.didComplete(task: task, error: error)
  }
}
