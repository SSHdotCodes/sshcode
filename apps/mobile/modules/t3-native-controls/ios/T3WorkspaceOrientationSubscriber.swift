import CryptoKit
import ExpoModulesCore
import Foundation
import Security
import UIKit
import UserNotifications

/// Caches cold-launch URL and protected-data readiness from UIKit lifecycle callbacks so JS can
/// read both synchronously without an async main-actor round-trip or deadlocking on main.sync.
final class T3LaunchState: @unchecked Sendable {
  static let shared = T3LaunchState()

  private let lock = NSLock()
  private var protectedDataAvailable: Bool?
  private var observers: [NSObjectProtocol] = []
  private var initialLaunchURL: URL?
  private var didReadLaunchURL = false

  @MainActor
  func applicationDidFinishLaunching(
    _ application: UIApplication,
    launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) {
    let available = application.isProtectedDataAvailable
    let launchURL = Self.extractLaunchURL(from: launchOptions)
    let needsObservers = lock.withLock { () -> Bool in
      protectedDataAvailable = available
      if initialLaunchURL == nil, !didReadLaunchURL, let launchURL {
        initialLaunchURL = launchURL
      }
      return observers.isEmpty
    }
    if needsObservers {
      installObservers()
      if available && ProcessInfo.processInfo.environment["ActivePrewarm"] != "1" {
        T3BuildExpiryWarning.checkInBackground()
      }
    }
  }

  @MainActor
  func updateProtectedDataAvailable(_ available: Bool) {
    lock.withLock {
      protectedDataAvailable = available
    }
  }

  func recordLaunchURLIfUnset(_ url: URL) {
    lock.withLock {
      guard initialLaunchURL == nil, !didReadLaunchURL else { return }
      initialLaunchURL = url
    }
  }

  func launchURLNow() -> String? {
    lock.withLock {
      didReadLaunchURL = true
      return initialLaunchURL?.absoluteString
    }
  }

  func isProtectedDataAvailableSync() -> Bool {
    if Thread.isMainThread {
      let available = MainActor.assumeIsolated {
        UIApplication.shared.isProtectedDataAvailable
      }
      lock.withLock {
        protectedDataAvailable = available
      }
      return available
    }
    if let cached = lock.withLock({ protectedDataAvailable }) {
      return cached
    }
    Task { @MainActor in
      self.updateProtectedDataAvailable(UIApplication.shared.isProtectedDataAvailable)
    }
    return false
  }

  @MainActor
  private func installObservers() {
    let center = NotificationCenter.default
    let becameAvailable = center.addObserver(
      forName: UIApplication.protectedDataDidBecomeAvailableNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      self.lock.withLock {
        self.protectedDataAvailable = true
      }
      T3BuildExpiryWarning.checkInBackground()
    }
    // This notification also reaches scene-based apps on a warm return from iOS Settings.
    let becameActive = center.addObserver(
      forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
    ) { [weak self] _ in
      if self?.isProtectedDataAvailableSync() == true {
        T3BuildExpiryWarning.checkInBackground()
      }
    }
    let willBecomeUnavailable = center.addObserver(
      forName: UIApplication.protectedDataWillBecomeUnavailableNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      self.lock.withLock {
        self.protectedDataAvailable = false
      }
    }
    lock.withLock {
      if observers.isEmpty {
        observers = [becameAvailable, willBecomeUnavailable, becameActive]
      } else {
        center.removeObserver(becameAvailable)
        center.removeObserver(willBecomeUnavailable)
        center.removeObserver(becameActive)
      }
    }
  }

  private static func extractLaunchURL(from launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> URL? {
    if let url = launchOptions?[.url] as? URL {
      return url
    }
    guard
      let activityDictionary = launchOptions?[.userActivityDictionary] as? [String: Any],
      let activity = activityDictionary["UIApplicationLaunchOptionsUserActivityKey"] as? NSUserActivity,
      activity.activityType == NSUserActivityTypeBrowsingWeb
    else {
      return nil
    }
    return activity.webpageURL
  }
}

/// Keep ordinary phones portrait-only while allowing a hinge-backed scene to rotate,
/// capture cold-launch protected-data/URL state, and start the native early WebSocket
/// on fresh foreground launches without adding a new pod file.
public final class T3WorkspaceOrientationSubscriber: ExpoAppDelegateSubscriber {
  private static let hingeWindows = NSHashTable<UIWindow>.weakObjects()
  private var earlySocketLaunchedAt: TimeInterval?

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    T3LaunchState.shared.applicationDidFinishLaunching(application, launchOptions: launchOptions)
    // A prewarmed process may sit for minutes before the user opens the app.
    if ProcessInfo.processInfo.environment["ActivePrewarm"] != "1" {
      earlySocketLaunchedAt = ProcessInfo.processInfo.systemUptime
    }
    return true
  }

  // Under the scene life cycle the app is still in the background at didFinishLaunching, so a
  // background launch shows only here: it never comes to the foreground soon after.
  public func applicationWillEnterForeground(_ application: UIApplication) {
    startEarlySocketIfFreshLaunch()
  }

  // Non-scene cold launches fire applicationDidBecomeActive without applicationWillEnterForeground.
  public func applicationDidBecomeActive(_ application: UIApplication) {
    T3LaunchState.shared.updateProtectedDataAvailable(application.isProtectedDataAvailable)
    startEarlySocketIfFreshLaunch()
  }

  private func startEarlySocketIfFreshLaunch() {
    guard let launchedAt = earlySocketLaunchedAt else { return }
    earlySocketLaunchedAt = nil
    guard ProcessInfo.processInfo.systemUptime - launchedAt < 5 else { return }
    DispatchQueue.global(qos: .userInitiated).async {
      T3EarlySocket.shared.start()
    }
  }

  public func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    T3LaunchState.shared.recordLaunchURLIfUnset(url)
    return false
  }

  public func application(
    _ application: UIApplication,
    continue userActivity: NSUserActivity,
    restorationHandler: @escaping ([any UIUserActivityRestoring]?) -> Void
  ) -> Bool {
    if userActivity.activityType == NSUserActivityTypeBrowsingWeb, let webpageURL = userActivity.webpageURL {
      T3LaunchState.shared.recordLaunchURLIfUnset(webpageURL)
    }
    return false
  }

  static func allowHingeOrientations(in window: UIWindow) {
    guard !hingeWindows.contains(window) else { return }
    hingeWindows.add(window)
    window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
  }

  public func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
    if UIDevice.current.userInterfaceIdiom == .pad {
      // Keep iPad orientation policy, including portrait-only showcase captures.
      let orientations = Bundle.main.object(forInfoDictionaryKey: "UISupportedInterfaceOrientations~ipad") as? [String] ?? []
      return orientations == ["UIInterfaceOrientationPortrait"] ? .portrait : .all
    }
    return window.map { Self.hingeWindows.contains($0) } == true ? .allButUpsideDown : .portrait
  }
}

// Lives in this file because the iOS project lists this pod's Swift files when pods are
// installed; a new file would not compile until then.
public final class T3BackgroundGraceSubscriber: ExpoAppDelegateSubscriber {
  private var task = UIBackgroundTaskIdentifier.invalid

  public func applicationWillResignActive(_ application: UIApplication) {
    guard task == .invalid else { return }
    task = application.beginBackgroundTask(withName: "SSHCode connection grace") { [weak self] in
      self?.endTask(application)
    }
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    endTask(application)
  }

  private func endTask(_ application: UIApplication) {
    guard task != .invalid else { return }
    application.endBackgroundTask(task)
    task = .invalid
  }
}

/// Warns once, two days ahead, before iOS stops opening this build because its provisioning
/// profile expires. It reads only this app's own bundle, off the main thread; never asks for
/// notification permission; logs nothing; and keeps one request under a stable identifier that
/// the next renewed build replaces when it is first opened.
actor T3BuildExpiryWarning {
  static let shared = T3BuildExpiryWarning()

  private static let identifier = "t3.build-expiry-warning"
  private static let handledKey = "T3BuildExpiryWarningHandled"
  private static let statusKey = "T3BuildExpiryWarningStatus"
  private var checking: Task<String, Never>?

  static func checkInBackground() {
    Task(priority: .utility) { _ = await shared.refresh() }
  }

  func refresh() async -> String {
    if let checking { return await checking.value }
    let task = Task { await Self.check() }
    checking = task
    let status = await task.value
    // Store only the local outcome. A missing receipt used to mean any of six things.
    UserDefaults.standard.set(status, forKey: Self.statusKey)
    checking = nil
    return status
  }

  private static func check() async -> String {
    let defaults = UserDefaults.standard
    let handled = defaults.object(forKey: handledKey) as? Date
    let bundle = Bundle.main.bundleURL
    // Never cache a failed read across an unlock.
    let expiry = T3BuildExpiry.earliestExpiry(appBundle: bundle)
    if expiry == nil && FileManager.default.fileExists(atPath: bundle.appendingPathComponent("embedded.mobileprovision").path) {
      return "unreadable"
    }
    if let handled, handled != expiry {
      let center = UNUserNotificationCenter.current()
      center.removePendingNotificationRequests(withIdentifiers: [identifier])
      center.removeDeliveredNotifications(withIdentifiers: [identifier])
      defaults.removeObject(forKey: handledKey)
    }
    guard let expiry else { return "noProfile" }
    let center = UNUserNotificationCenter.current()
    let settings = await center.notificationSettings()
    switch settings.authorizationStatus {
    case .notDetermined: return "needsPermission"
    case .denied: return "denied"
    case .authorized, .provisional, .ephemeral: break
    @unknown default: return "unavailable"
    }
    let pending = await center.pendingNotificationRequests().contains { $0.identifier == identifier }
    let now = Date()
    switch T3BuildExpiry.plan(expiry: expiry, handled: handled, pending: pending, now: now) {
    case .scheduled: return "scheduled"
    case .pastDue: return "pastDue"
    case .schedule(let fireDate):
      let content = UNMutableNotificationContent()
      content.title = T3BuildExpiry.title
      content.body = T3BuildExpiry.message(expiry: expiry)
      content.sound = .default
      let trigger = UNTimeIntervalNotificationTrigger(
        timeInterval: max(1, fireDate.timeIntervalSinceNow), repeats: false
      )
      do {
        try await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: trigger))
        guard await center.pendingNotificationRequests().contains(where: { $0.identifier == identifier }) else {
          return "failed"
        }
        defaults.set(expiry, forKey: handledKey)
        return "scheduled"
      } catch {
        return "failed"
      }
    }
  }
}

/// Foundation-only expiry rules, compiled on the host by scripts/build-expiry-warning.test.ts.
enum T3BuildExpiry {
  static let warningLead: TimeInterval = 48 * 60 * 60
  // Inside the last two days, warn a minute after the user opens the app rather than mid-launch.
  static let lateDelay: TimeInterval = 60
  static let maxProfileBytes = 512 * 1024
  static let maxExtensions = 16
  static let title = "Development build expires soon"

  /// Earliest expiry across the app's own profile and its bundled extensions' profiles, or nil
  /// when the app carries none (App Store, TestFlight and simulator builds).
  static func earliestExpiry(appBundle: URL) -> Date? {
    guard var earliest = readExpiry(bundle: appBundle) else { return nil }
    for folder in ["PlugIns", "Extensions"] {
      let items = (try? FileManager.default.contentsOfDirectory(
        at: appBundle.appendingPathComponent(folder, isDirectory: true),
        includingPropertiesForKeys: nil
      )) ?? []
      for item in items.filter({ $0.pathExtension == "appex" }).prefix(maxExtensions) {
        if let expiry = readExpiry(bundle: item), expiry < earliest {
          earliest = expiry
        }
      }
    }
    return earliest
  }

  /// Reads ExpirationDate from the XML plist inside a profile's CMS envelope. iOS verified the
  /// signature at launch; nothing else from the profile leaves this function.
  static func profileExpiry(_ data: Data) -> Date? {
    guard
      data.count <= maxProfileBytes,
      let start = data.range(of: Data("<?xml".utf8)),
      let end = data.range(of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex),
      let plist = try? PropertyListSerialization.propertyList(
        from: data.subdata(in: start.lowerBound..<end.upperBound),
        format: nil
      ) as? [String: Any]
    else { return nil }
    return plist["ExpirationDate"] as? Date
  }

  /// When to warn about `expiry`: two days ahead, or shortly after opening once inside that
  /// window. Nil when a warning could no longer arrive before the build stops opening.
  static func warningDate(expiry: Date, now: Date) -> Date? {
    let due = expiry.addingTimeInterval(-warningLead)
    if due > now { return due }
    let soon = now.addingTimeInterval(lateDelay)
    return soon < expiry ? soon : nil
  }

  enum Plan: Equatable {
    case scheduled
    case pastDue
    case schedule(Date)
  }

  static func plan(expiry: Date, handled: Date?, pending: Bool, now: Date) -> Plan {
    if expiry == handled {
      if pending { return .scheduled }
      // Before the due date a missing request was dropped. After it, avoid a second alert.
      if expiry.timeIntervalSince(now) <= warningLead { return .pastDue }
    }
    guard let fire = warningDate(expiry: expiry, now: now) else { return .pastDue }
    return .schedule(fire)
  }

  /// Body text with the expiry day and time in the device's locale, calendar and time zone.
  static func message(expiry: Date, style: Date.FormatStyle = Date.FormatStyle()) -> String {
    let when = expiry.formatted(style.weekday(.abbreviated).month(.abbreviated).day().hour().minute())
    return "This build stops opening \(when). Renew it before then."
  }

  private static func readExpiry(bundle: URL) -> Date? {
    guard let handle = try? FileHandle(forReadingFrom: bundle.appendingPathComponent("embedded.mobileprovision")) else {
      return nil
    }
    defer { try? handle.close() }
    guard let data = try? handle.read(upToCount: maxProfileBytes + 1) else { return nil }
    return profileExpiry(data)
  }
}

enum T3EarlySocketEvent {
  case open
  case message(URLSessionWebSocketTask.Message)
  case receiveFailed(URLSessionWebSocketTask, Error)
  case closed(URLSessionWebSocketTask.CloseCode, Data?)
  case completed(URLSessionTask, Error?)
}

struct EarlyBufferedMessage {
  let type: String
  let data: String

  var dictionary: [String: String] {
    ["type": type, "data": data]
  }
}

struct EarlyClaimSnapshot {
  let task: URLSessionWebSocketTask?
  let alreadyOpen: Bool
  let alreadyClosed: Bool
  let closeCode: Int?
  let closeReason: String?
  let sentBootstrapFrames: Int
  let sentBootstrapFramePayloads: [String]
  let bufferedMessages: [EarlyBufferedMessage]
  let bufferOverflowed: Bool
}

/// Normalized endpoint identity so claim matching compares full socket target components.
private struct EarlySocketTarget: Equatable {
  let scheme: String
  let host: String
  let port: Int
  let path: String
  let query: String?

  init?(urlString: String) {
    guard
      let components = URLComponents(string: urlString),
      let rawScheme = components.scheme?.lowercased(),
      rawScheme == "wss" || rawScheme == "ws",
      let rawHost = components.host?.lowercased(),
      !rawHost.isEmpty
    else { return nil }
    self.scheme = rawScheme
    self.host = rawHost
    self.port = components.port ?? (rawScheme == "wss" ? 443 : 80)
    self.path = components.percentEncodedPath.isEmpty ? "/" : components.percentEncodedPath
    self.query = components.percentEncodedQuery
  }
}

/// What JS saved for this socket. Secrets stay in the Keychain catalog that `credential` names.
private struct EarlyLaunchHint: Codable {
  struct Credential: Codable {
    let store: String
    let key: String
  }

  /// `T3EarlySocket.hintFormat` when this build wrote the hint; older builds wrote none.
  let format: String?
  /// `direct` (LAN, tailnet) or `relay` (T3 Connect).
  let route: String?
  /// `hostname:port` of `url`.
  let address: String?
  let url: String
  let protocols: [String]
  let environmentId: String
  let scheme: String
  let credential: Credential
  let bootstrapFrames: [String]?
}

/// Whether a saved hint may open its socket. A T3 Connect route connects encrypted, which only
/// JavaScript can do, so a marked hint opens only as `direct` (LAN, tailnet). An unmarked hint
/// holding a relay-minted token was written by an older build, possibly for T3 Connect: never
/// opened. Unmarked LAN and tailnet hints (Keychain `credentials`) open as before.
func earlyLaunchHintIsUsable(
  format: String?,
  route: String?,
  address: String?,
  credentialStore: String,
  urlHost: String,
  urlPort: Int
) -> Bool {
  func bare(_ host: String) -> String {
    var host = host.lowercased()
    if host.hasPrefix("["), host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
    return host
  }
  let urlAddress = "\(bare(urlHost)):\(urlPort)"
  func names(_ value: String?) -> Bool {
    guard let value, let colon = value.lastIndex(of: ":") else { return false }
    return "\(bare(String(value[..<colon]))):\(value[value.index(after: colon)...])" == urlAddress
  }
  guard format == T3EarlySocket.hintFormat else {
    return format == nil && credentialStore == "credentials"
  }
  return route == "direct" && names(address)
}

/// The parts of the JS connection catalog (`t3code.connection-catalog.v1`) the early socket reads.
private struct EarlyConnectionCatalog: Decodable {
  struct Target: Decodable {
    let environmentId: String
  }

  struct Secret: Decodable {
    let token: String?
    let accessToken: String?
    let expiresAtEpochMs: Double?
  }

  struct StoredCredential: Decodable {
    let connectionId: String
    let credential: Secret
  }

  struct RelayToken: Decodable {
    let environmentId: String
    let accessToken: String
    let expiresAtEpochMs: Double
  }

  let targets: [Target]
  let credentials: [StoredCredential]
  let remoteDpopTokens: [RelayToken]
  let disabledEnvironmentIds: [String]?
  let restingEnvironmentIds: [String]?
}

private struct EarlyDpopPrivateJwk: Decodable {
  let kty: String
  let crv: String
  let x: String
  let y: String
  let d: String
}

/// The RPC socket to the last used environment, opened at process start before the JS bundle
/// evaluates. It is one attempt: JS claims it, or it closes after 10 s and JS dials as usual.
final class T3EarlySocket: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  static let shared = T3EarlySocket()

  private static let hintKey = "t3.earlySocket.hint"
  /// Matches `LAUNCH_HINT_FORMAT` in apps/mobile/src/native/nativeWebSocketLaunchHint.ts.
  static let hintFormat = "sshcode-early-socket/2"
  private static let catalogKey = "t3code.connection-catalog.v1"
  private static let dpopKeyKey = "t3code.cloud.dpop-proof-key"
  private static let maxBootstrapFrames = 8
  private static let maxBootstrapFrameBytes = 64 * 1024
  private static let maxBufferedFrames = 512
  private static let maxBufferedBytes = 4 * 1024 * 1024

  private let lock = NSLock()
  private let queue: OperationQueue = {
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    return queue
  }()
  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var target: EarlySocketTarget?
  private var environmentId = ""
  private var protocols: [String] = []
  private var authorization = ""
  private var bootstrapFrames: [String] = []
  private var outcome = "none"
  private var starting = false
  private var jsBooted = false
  private var isOpen = false
  private var isClosed = false
  private var closeCode: Int?
  private var closeReason: String?
  private var sentBootstrapFrames = 0
  private var sentBootstrapFramePayloads: [String] = []
  private var startedAt: TimeInterval?
  private var openedAt: TimeInterval?
  private var bufferedMessages: [EarlyBufferedMessage] = []
  private var bufferedBytes = 0
  private var bufferOverflowed = false
  private var sink: ((T3EarlySocketEvent) -> Void)?

  // MARK: Hint

  static func saveHint(_ json: String) {
    guard
      let data = json.data(using: .utf8),
      let hint = try? JSONDecoder().decode(EarlyLaunchHint.self, from: data),
      let url = URL(string: hint.url),
      isSecureOrLoopback(url),
      isUsable(hint)
    else { return }
    UserDefaults.standard.set(json, forKey: hintKey)
  }

  static func forgetHint(environmentId: String) {
    if let hint = readHint(), hint.environmentId == environmentId {
      UserDefaults.standard.removeObject(forKey: hintKey)
    }
    shared.giveUpIfEnvironment(environmentId, reason: "forgotten")
  }

  private static func readHint() -> EarlyLaunchHint? {
    guard
      let json = UserDefaults.standard.string(forKey: hintKey),
      let data = json.data(using: .utf8)
    else { return nil }
    return try? JSONDecoder().decode(EarlyLaunchHint.self, from: data)
  }

  private static func isUsable(_ hint: EarlyLaunchHint) -> Bool {
    guard let target = EarlySocketTarget(urlString: hint.url) else { return false }
    return earlyLaunchHintIsUsable(
      format: hint.format,
      route: hint.route,
      address: hint.address,
      credentialStore: hint.credential.store,
      urlHost: target.host,
      urlPort: target.port
    )
  }

  // MARK: Launch

  /// Prevents a late foreground callback from dialing a duplicate socket once JS is active.
  func markJsActive() {
    withLock {
      jsBooted = true
    }
  }

  func start() {
    let canStart = withLock { () -> Bool in
      guard !jsBooted, outcome == "none", !starting else { return false }
      starting = true
      return true
    }
    guard canStart else { return }

    guard let hint = Self.readHint() else {
      withLock { starting = false }
      return
    }
    // A hint that is not usable is dropped and never dialed. Removing it only clears this app's
    // own defaults, so a copy another defaults domain still supplies must not be read again.
    guard Self.isUsable(hint) else {
      UserDefaults.standard.removeObject(forKey: Self.hintKey)
      withLock { starting = false }
      return
    }
    guard
      let target = EarlySocketTarget(urlString: hint.url),
      let request = Self.request(for: hint)
    else {
      withLock { starting = false }
      return
    }
    let validatedBootstrapFrames = Self.validateBootstrapFrames(hint.bootstrapFrames)

    let configuration = URLSessionConfiguration.default
    // Dev clients register URLProtocol classes that intercept the upgrade and drop the socket.
    configuration.protocolClasses = []
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    let task = session.webSocketTask(with: request)
    task.maximumMessageSize = 128 * 1024 * 1024

    let started = withLock { () -> Bool in
      starting = false
      guard !jsBooted, outcome == "none" else { return false }
      self.session = session
      self.task = task
      self.target = target
      self.environmentId = hint.environmentId
      self.protocols = hint.protocols
      self.authorization = request.value(forHTTPHeaderField: "authorization") ?? ""
      self.bootstrapFrames = validatedBootstrapFrames
      self.outcome = "pending"
      self.startedAt = ProcessInfo.processInfo.systemUptime
      return true
    }
    guard started else {
      session.invalidateAndCancel()
      return
    }
    task.resume()
    receive(task)
    DispatchQueue.global().asyncAfter(deadline: .now() + 10) { [weak self] in
      self?.giveUp("timeout")
    }
  }

  private static func isLoopbackHost(_ rawHost: String) -> Bool {
    var host = rawHost.lowercased()
    if host.hasPrefix("["), host.hasSuffix("]") {
      host = String(host.dropFirst().dropLast())
    }
    while host.hasSuffix(".") {
      host.removeLast()
    }
    if host == "localhost" || host == "::1" { return true }
    let parts = host.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4 else { return false }
    let octets = parts.compactMap { part -> Int? in
      guard !part.isEmpty, part.allSatisfy(\.isASCII), part.allSatisfy(\.isNumber) else { return nil }
      return Int(part)
    }
    guard octets.count == 4, octets.allSatisfy({ (0...255).contains($0) }) else { return false }
    return octets[0] == 127
  }

  private static func isSecureOrLoopback(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), let host = url.host, !host.isEmpty else {
      return false
    }
    return scheme == "wss" || (scheme == "ws" && isLoopbackHost(host))
  }

  private static func isValidBootstrapFrame(_ frame: String) -> Bool {
    let trimmed = frame.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let data = Data(frame.utf8)
    guard data.count <= maxBootstrapFrameBytes else { return false }
    guard
      let object = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any],
      let frameTag = object["_tag"] as? String,
      frameTag == "Request",
      let id = object["id"] as? String,
      !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let rpcTag = object["tag"] as? String,
      !rpcTag.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return false }
    return true
  }

  private static func validateBootstrapFrames(_ frames: [String]?) -> [String] {
    guard let frames, !frames.isEmpty else { return [] }
    var valid: [String] = []
    valid.reserveCapacity(min(frames.count, maxBootstrapFrames))
    for frame in frames {
      guard valid.count < maxBootstrapFrames else { break }
      if isValidBootstrapFrame(frame) {
        valid.append(frame)
      }
    }
    return valid
  }

  /// The upgrade request JS would send, or nil when the hint is unsafe, resting, disabled,
  /// or its credential is gone.
  private static func request(for hint: EarlyLaunchHint) -> URLRequest? {
    guard let url = URL(string: hint.url), isSecureOrLoopback(url) else { return nil }
    guard
      let catalogJson = readKeychain(catalogKey),
      let catalog = try? JSONDecoder().decode(EarlyConnectionCatalog.self, from: catalogJson),
      catalog.targets.contains(where: { $0.environmentId == hint.environmentId }),
      !(catalog.disabledEnvironmentIds ?? []).contains(hint.environmentId),
      !(catalog.restingEnvironmentIds ?? []).contains(hint.environmentId),
      let token = token(in: catalog, for: hint)
    else { return nil }

    var request = URLRequest(url: url)
    request.setValue("\(hint.scheme) \(token)", forHTTPHeaderField: "authorization")
    if hint.scheme == "DPoP" {
      guard let proof = dpopProof(url: url, accessToken: token) else { return nil }
      request.setValue(proof, forHTTPHeaderField: "dpop")
    }
    if !hint.protocols.isEmpty {
      request.setValue(hint.protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
    }
    return request
  }

  private static func token(in catalog: EarlyConnectionCatalog, for hint: EarlyLaunchHint) -> String? {
    let token: String?
    let expiresAt: Double?
    switch (hint.credential.store, hint.scheme) {
    case ("credentials", "Bearer"):
      token = catalog.credentials.first { $0.connectionId == hint.credential.key }?.credential.token
      expiresAt = nil
    case ("credentials", "DPoP"):
      let secret = catalog.credentials.first { $0.connectionId == hint.credential.key }?.credential
      token = secret?.accessToken
      expiresAt = secret?.expiresAtEpochMs
    case ("remoteDpopTokens", "DPoP"):
      let stored = catalog.remoteDpopTokens.first { $0.environmentId == hint.credential.key }
      token = stored?.accessToken
      expiresAt = stored?.expiresAtEpochMs
    default:
      return nil
    }
    // JS renews a token this close to expiry before it connects, so this socket would go unused.
    if let expiresAt, expiresAt < (Date().timeIntervalSince1970 + 60) * 1000 { return nil }
    return token
  }

  /// Reads an expo-secure-store item. A locked device refuses the read, so the launch does nothing.
  private static func readKeychain(_ key: String) -> Data? {
    for service in ["app:no-auth", "app"] {
      let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrGeneric as String: Data(key.utf8),
        kSecAttrAccount as String: Data(key.utf8),
        kSecMatchLimit as String: kSecMatchLimitOne,
        kSecReturnData as String: kCFBooleanTrue as Any,
      ]
      var item: CFTypeRef?
      if SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data {
        return data
      }
    }
    return nil
  }

  /// The RFC 9449 proof JS mints for an upgrade: GET, the request URL as htu, ath of the token.
  private static func dpopProof(url: URL, accessToken: String) -> String? {
    guard
      let keyJson = readKeychain(dpopKeyKey),
      let jwk = try? JSONDecoder().decode(EarlyDpopPrivateJwk.self, from: keyJson),
      jwk.kty == "EC", jwk.crv == "P-256",
      let d = base64UrlDecode(jwk.d), let x = base64UrlDecode(jwk.x), let y = base64UrlDecode(jwk.y),
      let key = try? P256.Signing.PrivateKey(rawRepresentation: d),
      key.publicKey.x963Representation == Data([0x04]) + x + y,
      var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
    else { return nil }
    let secure = components.scheme?.lowercased() == "wss"
    components.scheme = secure ? "https" : "http"
    if components.port == (secure ? 443 : 80) { components.port = nil }
    if components.percentEncodedPath.isEmpty { components.percentEncodedPath = "/" }
    components.query = nil
    components.fragment = nil
    guard let htu = components.string else { return nil }

    let header: [String: Any] = [
      "typ": "dpop+jwt",
      "alg": "ES256",
      "jwk": ["kty": jwk.kty, "crv": jwk.crv, "x": jwk.x, "y": jwk.y],
    ]
    let payload: [String: Any] = [
      "htm": "GET",
      "htu": htu,
      "jti": UUID().uuidString.lowercased(),
      "iat": Int(Date().timeIntervalSince1970),
      "ath": base64UrlEncode(Data(SHA256.hash(data: Data(accessToken.utf8)))),
    ]
    guard
      let headerData = try? JSONSerialization.data(withJSONObject: header, options: [.withoutEscapingSlashes]),
      let payloadData = try? JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes]),
      let signature = try? key.signature(for: Data("\(base64UrlEncode(headerData)).\(base64UrlEncode(payloadData))".utf8))
    else { return nil }
    return "\(base64UrlEncode(headerData)).\(base64UrlEncode(payloadData)).\(base64UrlEncode(signature.rawRepresentation))"
  }

  private static func base64UrlEncode(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private static func base64UrlDecode(_ value: String) -> Data? {
    var base64 = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
    return Data(base64Encoded: base64)
  }

  // MARK: Claim

  private func matchesLocked(url: String, protocols: [String], authorization: String?) -> Bool {
    guard
      let candidateTarget = EarlySocketTarget(urlString: url),
      let currentTarget = target,
      let authorization,
      !authorization.isEmpty,
      !self.authorization.isEmpty
    else { return false }
    return currentTarget == candidateTarget
      && self.protocols == protocols
      && self.authorization == authorization
  }

  /// Synchronous check so JS can skip redundant work when an authenticated early socket
  /// for the same full target and authorization is already live or connecting.
  func hasMatchingEarlySocket(url: String, protocols: [String], authorization: String?) -> Bool {
    withLock {
      guard outcome == "pending", !isClosed, !bufferOverflowed else { return false }
      return matchesLocked(url: url, protocols: protocols, authorization: authorization)
    }
  }

  private struct ClaimResolution {
    let snapshot: EarlyClaimSnapshot?
    let sessionToInvalidate: URLSession?
  }

  private struct MessageResolution {
    let liveSink: ((T3EarlySocketEvent) -> Void)?
    let shouldContinue: Bool
    let taskToCancel: URLSessionWebSocketTask?
    let sessionToInvalidate: URLSession?
  }

  private struct ReceiveFailureResolution {
    let liveSink: ((T3EarlySocketEvent) -> Void)?
    let taskToCancel: URLSessionWebSocketTask?
    let sessionToInvalidate: URLSession?
  }

  private struct TerminationResolution {
    let liveSink: ((T3EarlySocketEvent) -> Void)?
    let sessionToInvalidate: URLSession?
  }

  /// Atomically claims the early socket, drains all buffered messages, and attaches the live
  /// event sink under a single lock so post-claim frames stream strictly after buffered ones.
  func claim(
    url: String,
    protocols: [String],
    authorization: String?,
    sink: @escaping (T3EarlySocketEvent) -> Void
  ) -> EarlyClaimSnapshot? {
    let resolution = withLock { () -> ClaimResolution in
      jsBooted = true
      guard outcome == "pending", !bufferOverflowed else {
        return ClaimResolution(snapshot: nil, sessionToInvalidate: nil)
      }
      guard matchesLocked(url: url, protocols: protocols, authorization: authorization) else {
        // Never abandon on mismatch: another environment on the same host may still claim it.
        return ClaimResolution(snapshot: nil, sessionToInvalidate: nil)
      }
      outcome = "claimed"
      self.bootstrapFrames = []
      let drainedMessages = bufferedMessages
      bufferedMessages = []
      bufferedBytes = 0
      let sentPayloads = sentBootstrapFramePayloads
      sentBootstrapFramePayloads = []
      let claimedTask = task
      let snapshot = EarlyClaimSnapshot(
        task: isClosed ? nil : claimedTask,
        alreadyOpen: isOpen,
        alreadyClosed: isClosed,
        closeCode: closeCode,
        closeReason: closeReason,
        sentBootstrapFrames: sentBootstrapFrames,
        sentBootstrapFramePayloads: sentPayloads,
        bufferedMessages: drainedMessages,
        bufferOverflowed: bufferOverflowed
      )
      if isClosed {
        let existingSession = session
        session = nil
        task = nil
        self.sink = nil
        self.authorization = ""
        return ClaimResolution(snapshot: snapshot, sessionToInvalidate: existingSession)
      }
      self.sink = sink
      return ClaimResolution(snapshot: snapshot, sessionToInvalidate: nil)
    }
    resolution.sessionToInvalidate?.finishTasksAndInvalidate()
    return resolution.snapshot
  }

  func status() -> [String: Any] {
    withLock { () -> [String: Any] in
      let now = ProcessInfo.processInfo.systemUptime
      var status: [String: Any] = [
        "outcome": outcome,
        "sentBootstrapFrames": sentBootstrapFrames,
        "bufferOverflowed": bufferOverflowed,
      ]
      if let startedAt { status["startedMsAgo"] = (now - startedAt) * 1000 }
      if let openedAt { status["openedMsAgo"] = (now - openedAt) * 1000 }
      return status
    }
  }

  /// Closes the socket when JS has not claimed it. The supervisor never hears of it.
  func giveUp(_ reason: String) {
    let ended = withLock { () -> (URLSessionWebSocketTask?, URLSession?)? in
      guard outcome == "pending" else { return nil }
      outcome = reason
      return clearResourcesLocked()
    }
    ended?.0?.cancel(with: .goingAway, reason: nil)
    ended?.1?.finishTasksAndInvalidate()
  }

  func giveUpIfEnvironment(_ environmentId: String, reason: String) {
    let ended = withLock { () -> (URLSessionWebSocketTask?, URLSession?)? in
      guard outcome == "pending", self.environmentId == environmentId else { return nil }
      outcome = reason
      return clearResourcesLocked()
    }
    ended?.0?.cancel(with: .goingAway, reason: nil)
    ended?.1?.finishTasksAndInvalidate()
  }

  /// Tears down any pending or claimed early socket when the Expo module is destroyed.
  func invalidateOnModuleDestroy() {
    let ended = withLock { () -> (URLSessionWebSocketTask?, URLSession?) in
      jsBooted = true
      if outcome == "pending" { outcome = "closed" }
      return clearResourcesLocked()
    }
    ended.0?.cancel(with: .goingAway, reason: nil)
    ended.1?.finishTasksAndInvalidate()
  }

  private func clearResourcesLocked() -> (URLSessionWebSocketTask?, URLSession?) {
    let existingTask = task
    let existingSession = session
    task = nil
    session = nil
    sink = nil
    authorization = ""
    bootstrapFrames = []
    sentBootstrapFramePayloads = []
    bufferedMessages = []
    bufferedBytes = 0
    return (existingTask, existingSession)
  }

  // MARK: Events

  private func receive(_ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        let shouldContinue = self.handleMessage(message)
        if shouldContinue { self.receive(task) }
      case .failure(let error):
        self.handleReceiveFailure(error, task: task)
      }
    }
  }

  private func handleMessage(_ message: URLSessionWebSocketTask.Message) -> Bool {
    let resolution = withLock { () -> MessageResolution in
      if let sink {
        return MessageResolution(liveSink: sink, shouldContinue: true, taskToCancel: nil, sessionToInvalidate: nil)
      }
      guard outcome == "pending", !isClosed, !bufferOverflowed else {
        return MessageResolution(liveSink: nil, shouldContinue: false, taskToCancel: nil, sessionToInvalidate: nil)
      }
      let entry: EarlyBufferedMessage
      let byteCount: Int
      switch message {
      case .string(let text):
        entry = EarlyBufferedMessage(type: "text", data: text)
        byteCount = text.utf8.count
      case .data(let data):
        entry = EarlyBufferedMessage(type: "binary", data: data.base64EncodedString())
        byteCount = data.count
      @unknown default:
        return MessageResolution(liveSink: nil, shouldContinue: true, taskToCancel: nil, sessionToInvalidate: nil)
      }
      if bufferedMessages.count >= Self.maxBufferedFrames || bufferedBytes + byteCount > Self.maxBufferedBytes {
        // task.receive already consumed this frame; drop the whole early socket rather than
        // handing JS a truncated stream that would corrupt frame-part reassembly.
        bufferOverflowed = true
        outcome = "overflow"
        let (existingTask, existingSession) = clearResourcesLocked()
        return MessageResolution(
          liveSink: nil,
          shouldContinue: false,
          taskToCancel: existingTask,
          sessionToInvalidate: existingSession
        )
      }
      bufferedMessages.append(entry)
      bufferedBytes += byteCount
      return MessageResolution(liveSink: nil, shouldContinue: true, taskToCancel: nil, sessionToInvalidate: nil)
    }
    if let liveSink = resolution.liveSink {
      liveSink(.message(message))
    }
    resolution.taskToCancel?.cancel(with: .goingAway, reason: nil)
    resolution.sessionToInvalidate?.finishTasksAndInvalidate()
    return resolution.shouldContinue
  }

  private func handleReceiveFailure(_ error: Error, task failedTask: URLSessionWebSocketTask) {
    let resolution = withLock { () -> ReceiveFailureResolution in
      if let sink {
        return ReceiveFailureResolution(liveSink: sink, taskToCancel: nil, sessionToInvalidate: session)
      }
      guard outcome == "pending" else {
        return ReceiveFailureResolution(liveSink: nil, taskToCancel: nil, sessionToInvalidate: session)
      }
      if !isOpen {
        let status = (failedTask.response as? HTTPURLResponse)?.statusCode
        outcome = status != nil && status != 101 ? "refused" : "closed"
        let (existingTask, existingSession) = clearResourcesLocked()
        return ReceiveFailureResolution(
          liveSink: nil,
          taskToCancel: existingTask ?? failedTask,
          sessionToInvalidate: existingSession
        )
      }
      isClosed = true
      if closeCode == nil {
        closeCode = 1006
        closeReason = ""
      }
      let existingTask = task ?? failedTask
      let existingSession = session
      task = nil
      session = nil
      bootstrapFrames = []
      return ReceiveFailureResolution(liveSink: nil, taskToCancel: existingTask, sessionToInvalidate: existingSession)
    }
    if let liveSink = resolution.liveSink {
      liveSink(.receiveFailed(failedTask, error))
      resolution.sessionToInvalidate?.finishTasksAndInvalidate()
    } else {
      resolution.taskToCancel?.cancel()
      resolution.sessionToInvalidate?.finishTasksAndInvalidate()
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    let liveSink = withLock { () -> ((T3EarlySocketEvent) -> Void)? in
      openedAt = ProcessInfo.processInfo.systemUptime
      isOpen = true
      if let sink {
        return sink
      }
      guard outcome == "pending", !isClosed, !bufferOverflowed else { return nil }
      // Enqueue pipelined bootstrap frames while holding the lock so claim() sees the exact
      // payloads and any post-claim JS send() cannot overtake them.
      let frames = bootstrapFrames
      bootstrapFrames = []
      for frame in frames {
        sentBootstrapFramePayloads.append(frame)
        webSocketTask.send(.string(frame)) { [weak self] error in
          if let error {
            self?.handleReceiveFailure(error, task: webSocketTask)
          }
        }
      }
      sentBootstrapFrames = sentBootstrapFramePayloads.count
      return nil
    }
    liveSink?(.open)
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    let resolution = withLock { () -> TerminationResolution in
      if let sink {
        return TerminationResolution(liveSink: sink, sessionToInvalidate: self.session)
      }
      guard outcome == "pending" else {
        return TerminationResolution(liveSink: nil, sessionToInvalidate: self.session)
      }
      isClosed = true
      self.closeCode = closeCode.rawValue
      self.closeReason = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
      let existingSession = self.session
      self.session = nil
      self.task = nil
      self.bootstrapFrames = []
      return TerminationResolution(liveSink: nil, sessionToInvalidate: existingSession)
    }
    resolution.liveSink?(.closed(closeCode, reason))
    resolution.sessionToInvalidate?.finishTasksAndInvalidate()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let resolution = withLock { () -> TerminationResolution in
      let existingSession = self.session ?? session
      if let sink {
        self.session = nil
        self.task = nil
        self.sink = nil
        self.authorization = ""
        self.bootstrapFrames = []
        return TerminationResolution(liveSink: sink, sessionToInvalidate: existingSession)
      }
      if outcome == "pending" {
        if !isOpen {
          let status = (task.response as? HTTPURLResponse)?.statusCode
          outcome = status != nil && status != 101 ? "refused" : "closed"
          _ = clearResourcesLocked()
        } else {
          isClosed = true
          if closeCode == nil {
            closeCode = error == nil ? 1005 : 1006
            closeReason = ""
          }
          self.session = nil
          self.task = nil
          self.bootstrapFrames = []
        }
      } else {
        _ = clearResourcesLocked()
      }
      return TerminationResolution(liveSink: nil, sessionToInvalidate: existingSession)
    }
    resolution.liveSink?(.completed(task, error))
    resolution.sessionToInvalidate?.finishTasksAndInvalidate()
  }

  func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
    withLock {
      if self.session === session {
        self.session = nil
        self.task = nil
        self.sink = nil
        self.bootstrapFrames = []
        if outcome != "pending" {
          self.authorization = ""
          self.sentBootstrapFramePayloads = []
        }
      }
    }
  }

  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}
