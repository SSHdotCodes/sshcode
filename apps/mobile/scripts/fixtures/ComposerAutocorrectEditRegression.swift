import Foundation

// What expo-modules-core hands an untyped `[String: Any]` argument: `JavaScriptValue.getAny()`
// reads every JS number as a Double.
@main
enum ComposerAutocorrectEditRegression {
  static func main() {
    let fromJs: [String: Any] = [
      "start": Double(51),
      "end": Double(58),
      "original": "thtough",
      "replacement": "through",
      "backspaceUndoes": true,
    ]

    guard let edit = ComposerAutocorrectEdit(fromJs) else {
      print("rejected")
      exit(1)
    }
    let read = edit.start == 51 && edit.end == 58 && edit.original == "thtough"
      && edit.replacement == "through" && edit.backspaceUndoes
    let rejectsFraction = ComposerAutocorrectEdit(fromJs.merging(["start": 1.5]) { $1 }) == nil
    let readsInts = ComposerAutocorrectEdit(fromJs.merging(["start": 51, "end": 58]) { $1 })?.end == 58
    print(read && rejectsFraction && readsInts ? "passed" : "misread")
  }
}
