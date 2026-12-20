import ExpoModulesCore
import UIKit

/// Reports geometry in the observing view's coordinate space, including system
/// reservations that safe-area rectangles cannot represent, such as the fold.
final class T3LayoutMetricsView: ExpoView {
  let onMetricsChange = EventDispatcher()
  private var lastMetrics: NSDictionary?
  /// Only rotation reads this. Layout follows the window's size class and reserved regions,
  /// so metrics publish at once instead of waiting for a hinge that ordinary iPhones lack.
  private var hasHinge = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    registerForTraitChanges([UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]) { (view: T3LayoutMetricsView, _: UITraitCollection) in
      view.publishMetrics()
    }
    // The hinge and vertical-bar APIs ship in the iOS 27.1 SDK, whose UIKit is 9127.0.85.
    // Xcode 27.0 has Swift 6.4 but the 27.0 SDK (UIKit 9127.0.84), so gate on the SDK.
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      addInteraction(UIHingeInteraction { [weak self] _, update in
        // Capability survives temporary detachment and does not follow the hinge angle.
        guard let self, self.window != nil, !self.hasHinge, update.hinge != nil else { return }
        self.hasHinge = true
        self.publishMetrics()
      })
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (view: T3LayoutMetricsView, _: UITraitCollection) in
        view.publishMetrics()
      }
    }
    #endif
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    lastMetrics = nil
    publishMetrics()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    publishMetrics()
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    publishMetrics()
  }

  private func publishMetrics() {
    guard let window, bounds.width > 0, bounds.height > 0 else { return }
    if hasHinge {
      T3WorkspaceOrientationSubscriber.allowHingeOrientations(in: window)
    }
    var verticalBarEdge = "none"
    var regions: [[String: Any]] = []
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
      switch traitCollection.verticalBarEdge {
      case .leading: verticalBarEdge = rtl ? "right" : "left"
      case .trailing: verticalBarEdge = rtl ? "left" : "right"
      default: break
      }
      for kind in [UIView.ReservedRegion.Kind.division, .occlusion] {
        for region in reservedRegions(kind: kind) where region.isActive {
          let frame = region.frame.intersection(bounds)
          guard !frame.isNull, !frame.isEmpty else { continue }
          regions.append([
            "kind": kind == .division ? "division" : "occlusion",
            "x": frame.minX, "y": frame.minY,
            "width": frame.width, "height": frame.height,
          ])
        }
      }
    }
    #endif
    let metrics: [String: Any] = [
      "width": bounds.width, "height": bounds.height,
      "hasHinge": hasHinge,
      "horizontalSizeClass": traitCollection.horizontalSizeClass == .regular ? "regular" : "compact",
      "verticalBarEdge": verticalBarEdge,
      "safeArea": [
        "top": safeAreaInsets.top, "bottom": safeAreaInsets.bottom,
        "left": safeAreaInsets.left, "right": safeAreaInsets.right,
      ],
      "reservedRegions": regions,
    ]
    let next = metrics as NSDictionary
    guard lastMetrics?.isEqual(next) != true else { return }
    lastMetrics = next
    onMetricsChange(metrics)
  }
}

/// The Duo's clock and Live Activities can move the native buttons without
/// changing safeAreaInsets. Ask the buttons for their public popover anchors.
/// This observer only lives alongside the usage strip. It never requests frames.
final class T3VerticalBarView: ExpoView {
  let onBarChange = EventDispatcher()
  private var updates: UIUpdateLink?
  private var previous: (kind: String, bottom: Int)?

  override func didMoveToWindow() {
    super.didMoveToWindow()
    isUserInteractionEnabled = false
    updates?.isEnabled = false
    updates = nil
    previous = nil
    guard window != nil else { return }
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      let link = UIUpdateLink(view: self)
      link.addAction(to: .afterCATransactionCommit) { [weak self] _, _ in
        self?.readButtons()
      }
      link.isEnabled = true
      updates = link
    }
    #endif
  }

  #if canImport(UIKit, _version: 9127.0.85)
  @available(iOS 27.1, *)
  private func readButtons() {
    guard let root = window?.rootViewController, !bounds.isEmpty else { return }
    let leading = traitCollection.verticalBarEdge == .leading
    let left = leading != (effectiveUserInterfaceLayoutDirection == .rightToLeft)
    let edgeX = left ? bounds.minX : bounds.maxX
    var bottom = 0
    var kind = ""
    func visit(_ controller: UIViewController) {
      guard controller.viewIfLoaded?.window === window else { return }
      if let tabs = controller as? UITabBarController {
        if let selected = tabs.selectedViewController { visit(selected) }
        return
      }
      if let stack = controller as? UINavigationController {
        if let item = stack.navigationBar.topItem {
          for button in item.rightBarButtonItems ?? [] {
            let screen: String
            switch button.identifier {
            case "workspace-compose", "workspace-recent", "workspace-settings": screen = "list"
            case "thread-right-side-chat": screen = "chat"
            default: continue
            }
            guard let rect = button.frame(in: self), !rect.isEmpty, rect.intersects(bounds),
                  abs(rect.midX - edgeX) < 82, rect.midY > 100 else { continue }
            // Some symbols have an anchor smaller than the surrounding glass.
            let edge = Int(ceil(max(rect.maxY, rect.midY + 24)))
            if edge > bottom {
              bottom = edge
              kind = screen
            }
          }
        }
        if let top = stack.topViewController { visit(top) }
        return
      }
      for child in controller.children { visit(child) }
    }
    visit(root)
    guard previous?.kind != kind || previous?.bottom != bottom else { return }
    previous = (kind, bottom)
    onBarChange(["kind": kind, "bottom": bottom])
  }
  #endif
}
