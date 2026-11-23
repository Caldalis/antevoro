// --look 模式（D77）：读一个应用（默认最前面的）聚焦窗口里看得见的文字，给心智主动看内容用。要辅助功能权限。
// 只读：不按、不聚焦、不改值。唯一会写的是 Chromium 系应用的 AXManualAccessibility（不打开它们不生成辅助功能树），读完就关回去。
// 排除名单里的应用、密码框一律不读。输出一行 JSON。
import AppKit
import Foundation
import ApplicationServices

let LOOK_HARD_CAP = 400_000

func axElement(_ el: AXUIElement, _ attr: String) -> AXUIElement? {
  var v: AnyObject?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success, let x = v, CFGetTypeID(x) == AXUIElementGetTypeID() else { return nil }
  return (x as! AXUIElement)
}
func axURL(_ el: AXUIElement) -> String? {
  var v: AnyObject?
  guard AXUIElementCopyAttributeValue(el, kAXURLAttribute as CFString, &v) == .success, let x = v else { return nil }
  if let u = x as? URL { return u.absoluteString }
  if let s = x as? String { return s }
  return nil
}

struct LookText {
  var lines: [String] = []
  var size = 0
  var nodes = 0
  var url: String? = nil
  var full: Bool { size >= LOOK_HARD_CAP }
  mutating func add(_ s: String) {
    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
    if t.isEmpty || full || lines.last == t { return }
    lines.append(t); size += t.count + 1
  }
}

// 读文字的角色：静态文字、文本区（终端的回滚、编辑器）、文本框、标题、链接、单元格。密码框跳过
func collect(_ el: AXUIElement, depth: Int, into out: inout LookText) {
  if depth > 80 || out.nodes > 40_000 || out.full { return }
  out.nodes += 1
  let role = axStr(el, kAXRoleAttribute as String) ?? ""
  let sub = axStr(el, kAXSubroleAttribute as String) ?? ""
  if role == "AXSecureTextField" || sub == "AXSecureTextField" { return }
  if role == "AXWebArea", out.url == nil { out.url = axURL(el) }
  switch role {
  case "AXStaticText", "AXTextArea", "AXTextField", "AXHeading", "AXCell":
    if let v = axStr(el, kAXValueAttribute as String), !v.isEmpty { out.add(v) }
    else if let t = axStr(el, kAXTitleAttribute as String) ?? axStr(el, kAXDescriptionAttribute as String) { out.add(t) }
    if role == "AXTextArea" || role == "AXTextField" { return }   // 文本区的孩子是逐行的重复
  case "AXLink":
    if let t = axStr(el, kAXTitleAttribute as String) ?? axStr(el, kAXDescriptionAttribute as String), !t.isEmpty, axChildren(el).isEmpty { out.add(t) }
  case "AXImage":
    if let d = axStr(el, kAXDescriptionAttribute as String), !d.isEmpty { out.add("[图片：\(d)]") }
  default: break
  }
  for c in axChildren(el) { collect(c, depth: depth + 1, into: &out); if out.full { return } }
}

func lookWindow(_ app: AXUIElement) -> AXUIElement? {
  if let w = axElement(app, kAXFocusedWindowAttribute as String) { return w }
  if let w = axElement(app, kAXMainWindowAttribute as String) { return w }
  var v: AnyObject?
  if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &v) == .success, let arr = v as? [AXUIElement], let first = arr.first { return first }
  return nil
}

// 按名字找应用：bundle id、系统语言下的名字（中文系统里 TextEdit 叫"文本编辑"）、.app 文件名、可执行文件名，先精确再后缀再包含
func findApp(_ query: String?) -> NSRunningApplication? {
  guard let q = query?.trimmingCharacters(in: .whitespaces).lowercased(), !q.isEmpty else { return NSWorkspace.shared.frontmostApplication }
  let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
  func names(_ a: NSRunningApplication) -> [String] {
    [a.bundleIdentifier, a.localizedName, a.bundleURL?.deletingPathExtension().lastPathComponent, a.executableURL?.lastPathComponent].compactMap { $0?.lowercased() }
  }
  return apps.first { names($0).contains(q) }
    ?? apps.first { ($0.bundleIdentifier ?? "").lowercased().hasSuffix("." + q) }
    ?? apps.first { names($0).contains { $0.contains(q) } }
}

// 截图要的窗口号：这个应用在屏幕上最前面的普通窗口（CGWindowList 从前往后排）。列窗口号不要权限
func runWindowId(app query: String?, excluded: [String]) {
  guard let a = findApp(query) else { emit("window", ["ok": false, "error": "not-running"]); return }
  let name = a.localizedName ?? ""
  let bid = a.bundleIdentifier ?? ""
  if excluded.contains(name.lowercased()) || excluded.contains(bid.lowercased()) { emit("window", ["ok": false, "error": "excluded", "app": name]); return }
  var o: [String: Any] = ["ok": true, "app": name, "bundle": bid]
  if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
     let w = list.first(where: { ($0[kCGWindowOwnerPID as String] as? Int32) == a.processIdentifier && ($0[kCGWindowLayer as String] as? Int) == 0 }),
     let n = w[kCGWindowNumber as String] as? Int { o["window"] = n }
  emit("window", o)
}

func runLook(bundle: String?, excluded: [String]) {
  func fail(_ why: String, _ extra: [String: Any] = [:]) { emit("look", ["ok": false, "error": why].merging(extra) { a, _ in a }) }
  guard AXIsProcessTrusted() else { return fail("no-accessibility") }
  guard let a = findApp(bundle) else { return fail("not-running") }
  let name = a.localizedName ?? ""
  let bid = a.bundleIdentifier ?? ""
  if excluded.contains(name.lowercased()) || excluded.contains(bid.lowercased()) { return fail("excluded", ["app": name]) }
  let app = AXUIElementCreateApplication(a.processIdentifier)
  AXUIElementSetMessagingTimeout(app, 2.0)
  guard var win = lookWindow(app) else { return fail("no-window", ["app": name, "bundle": bid]) }
  var out = LookText()
  collect(win, depth: 0, into: &out)
  // Chromium、Electron 不开 AXManualAccessibility 只给窗口外壳：字太少就打开、等它建树、再读一次，读完关回去
  var forced = false
  if out.size < 400 {
    let r = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    if r == .success {
      forced = true
      Thread.sleep(forTimeInterval: 0.6)
      win = lookWindow(app) ?? win
      out = LookText()
      collect(win, depth: 0, into: &out)
    }
  }
  if forced { AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanFalse) }
  let text = out.lines.joined(separator: "\n")
  var o: [String: Any] = ["ok": true, "app": name, "bundle": bid, "text": String(text.prefix(LOOK_HARD_CAP)), "truncated": out.full, "nodes": out.nodes, "forced": forced]
  if let t = axStr(win, kAXTitleAttribute as String) { o["title"] = t }
  if let u = out.url { o["url"] = u }
  emit("look", o)
}
