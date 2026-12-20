import Foundation

// Drives the Foundation-only T3BuildExpiry rules with disposable fake profiles.
@main
enum BuildExpiryWarningRegression {
  static let hour: TimeInterval = 60 * 60
  static let day: TimeInterval = 24 * hour
  static let now = Date(timeIntervalSince1970: 1_800_000_000)

  static func main() {
    let ok: Bool
    switch CommandLine.arguments.dropFirst().first {
    case "parse": ok = parse()
    case "bundle": ok = bundle()
    case "schedule": ok = schedule()
    case "plan": ok = plan()
    case "message": ok = message()
    default: ok = false
    }
    print(ok ? "passed" : "failed")
  }

  // The XML plist inside a CMS envelope's binary framing, as in embedded.mobileprovision.
  static func profile(expiring date: Date) -> Data {
    var data = Data([0x30, 0x82, 0x2F, 0x1A, 0x06, 0x09, 0x2A, 0x86, 0x48, 0xF7, 0x00, 0xFF])
    data.append(Data("""
      <?xml version="1.0" encoding="UTF-8"?>
      <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
      <plist version="1.0">
      <dict>
        <key>ExpirationDate</key>
        <date>\(ISO8601DateFormatter().string(from: date))</date>
        <key>ProvisionedDevices</key>
        <array><string>00000000-0000000000000000</string></array>
      </dict>
      </plist>
      """.utf8))
    data.append(Data([0xA1, 0x82, 0x01, 0x00, 0x30, 0x00, 0xFF]))
    return data
  }

  static func parse() -> Bool {
    let expiry = now.addingTimeInterval(7 * day)
    var oversized = profile(expiring: expiry)
    oversized.append(Data(count: T3BuildExpiry.maxProfileBytes))
    return T3BuildExpiry.profileExpiry(profile(expiring: expiry)) == expiry
      && T3BuildExpiry.profileExpiry(Data("not a profile".utf8)) == nil
      && T3BuildExpiry.profileExpiry(oversized) == nil
  }

  // The earliest of the app's and its extensions' profiles; no app profile means no warning.
  static func bundle() -> Bool {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("t3-build-expiry-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    func install(_ path: String, expiring date: Date?) {
      let bundle = root.appendingPathComponent(path, isDirectory: true)
      try? FileManager.default.createDirectory(at: bundle, withIntermediateDirectories: true)
      if let date {
        try? profile(expiring: date).write(to: bundle.appendingPathComponent("embedded.mobileprovision"))
      }
    }
    install("Signed.app", expiring: now.addingTimeInterval(7 * day))
    install("Signed.app/PlugIns/Widgets.appex", expiring: now.addingTimeInterval(5 * day))
    install("Signed.app/PlugIns/Unsigned.appex", expiring: nil)
    install("Signed.app/Extensions/Later.appex", expiring: now.addingTimeInterval(9 * day))
    install("Store.app", expiring: nil)
    install("Store.app/PlugIns/Widgets.appex", expiring: now.addingTimeInterval(5 * day))
    return T3BuildExpiry.earliestExpiry(appBundle: root.appendingPathComponent("Signed.app"))
      == now.addingTimeInterval(5 * day)
      && T3BuildExpiry.earliestExpiry(appBundle: root.appendingPathComponent("Store.app")) == nil
  }

  static func schedule() -> Bool {
    T3BuildExpiry.warningDate(expiry: now.addingTimeInterval(7 * day), now: now)
      == now.addingTimeInterval(5 * day)
      && T3BuildExpiry.warningDate(expiry: now.addingTimeInterval(30 * hour), now: now)
      == now.addingTimeInterval(T3BuildExpiry.lateDelay)
      && T3BuildExpiry.warningDate(expiry: now.addingTimeInterval(30), now: now) == nil
      && T3BuildExpiry.warningDate(expiry: now.addingTimeInterval(-1), now: now) == nil
  }

  static func plan() -> Bool {
    let first = now.addingTimeInterval(7 * day)
    let renewed = now.addingTimeInterval(14 * day)
    let late = now.addingTimeInterval(30 * hour)
    func check(_ expiry: Date, _ handled: Date?, _ pending: Bool) -> T3BuildExpiry.Plan {
      T3BuildExpiry.plan(expiry: expiry, handled: handled, pending: pending, now: now)
    }
    return check(first, nil, false) == .schedule(first.addingTimeInterval(-2 * day))
      && check(first, first, true) == .scheduled
      && check(first, first, false) == .schedule(first.addingTimeInterval(-2 * day))
      && check(renewed, first, true) == .schedule(renewed.addingTimeInterval(-2 * day))
      && check(late, nil, false) == .schedule(now.addingTimeInterval(T3BuildExpiry.lateDelay))
      && check(late, late, true) == .scheduled
      && check(late, late, false) == .pastDue
      && check(now.addingTimeInterval(2 * day), now.addingTimeInterval(2 * day), false) == .pastDue
  }

  static func message() -> Bool {
    let expiry = ISO8601DateFormatter().date(from: "2026-12-18T15:12:00Z")!
    func text(_ locale: String) -> String {
      T3BuildExpiry.message(
        expiry: expiry,
        style: Date.FormatStyle(
          locale: Locale(identifier: locale),
          calendar: Calendar(identifier: .gregorian),
          timeZone: TimeZone(identifier: "UTC")!
        )
      )
    }
    let english = text("en_US")
    let french = text("fr_FR")
    return english.hasPrefix("This build stops opening Fri, Dec 18")
      && english.contains("3:12")
      && english.hasSuffix(". Renew it before then.")
      && french.contains("18 déc.")
      && french.contains("15:12")
  }
}
