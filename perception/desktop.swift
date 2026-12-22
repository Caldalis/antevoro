// --desktop <bundle> 模式：给 agent 配方当手脚（architecture-v3 §1 desktop-helper，阶段 V）。要辅助功能权限。
// 一次只伺候一个应用：任何请求都只在那个 bundle 的 AX 树里找，别的应用碰不到。stdin 一行一个请求，stdout 一行一个应答，同一个 id。
// 盯人：{"op":"guard","on":true} 之后有真实键鼠事件就不再碰界面；{"op":"idle"} 问用户动没动。
// 请求：{"id":1,"op":"tree","depth":6,"max":300} | {"op":"act","ref":"0/2","action":"press|focus|setValue","value":"x"} | {"op":"type","text":"..."}
//      {"op":"key","key":"return","modifiers":["cmd"]} | {"op":"activate"} | {"op":"check","contains":"36","role":"AXStaticText"} | {"op":"info"}
import AppKit
import Foundation
import ApplicationServices

struct Node { let ref: String; let el: AXUIElement; let role: String; let label: String; let value: String; let enabled: Bool; let frame: CGRect?; let depth: Int }

func axStr(_ el: AXUIElement, _ attr: String) -> String? {
  var v: AnyObject?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success, let x = v else { return nil }
  if let s = x as? String { return s }
  if let n = x as? NSNumber { return n.stringValue }
  if let u = x as? NSAttributedString { return u.string }
  return nil
}
func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
  var v: AnyObject?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success, let b = v as? Bool else { return nil }
  return b
}
func axChildren(_ el: AXUIElement) -> [AXUIElement] {
  var v: AnyObject?
  guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &v) == .success, let arr = v as? [AXUIElement] else { return [] }
  return arr
}
func axFrame(_ el: AXUIElement) -> CGRect? {
  var p: AnyObject?; var s: AnyObject?
  guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &p) == .success,
        AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &s) == .success,
        let pv = p, let sv = s,
        CFGetTypeID(pv) == AXValueGetTypeID(), CFGetTypeID(sv) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero; var sz = CGSize.zero
  guard AXValueGetValue(pv as! AXValue, .cgPoint, &pt), AXValueGetValue(sv as! AXValue, .cgSize, &sz) else { return nil }
  return CGRect(origin: pt, size: sz)
}

final class Desktop {
  let bundle: String
  // 命令行助手不跑 RunLoop：用 LaunchServices 实时查进程，避免 NSWorkspace.runningApplications 缓存过期
  var app: NSRunningApplication? {
    NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first {
      !$0.isTerminated && (kill($0.processIdentifier, 0) == 0 || errno != ESRCH)
    }
  }
  init(bundle: String) { self.bundle = bundle }

  func root() -> AXUIElement? { app.map { AXUIElementCreateApplication($0.processIdentifier) } }

  // 深度优先，带上限：ref 是从应用根开始的子索引路径，两次调用之间大体稳定
  func walk(depth maxDepth: Int, max: Int) -> [Node] {
    guard let r = root() else { return [] }
    var out: [Node] = []
    func rec(_ el: AXUIElement, _ ref: String, _ depth: Int) {
      if out.count >= max || depth > maxDepth { return }
      let role = axStr(el, kAXRoleAttribute as String) ?? "?"
      let label = axStr(el, kAXTitleAttribute as String) ?? axStr(el, kAXDescriptionAttribute as String) ?? axStr(el, kAXHelpAttribute as String) ?? ""
      let value = axStr(el, kAXValueAttribute as String) ?? ""
      let enabled = axBool(el, kAXEnabledAttribute as String) ?? true
      out.append(Node(ref: ref, el: el, role: role, label: String(label.prefix(80)), value: String(value.prefix(120)), enabled: enabled, frame: axFrame(el), depth: depth))
      for (i, c) in axChildren(el).enumerated() { rec(c, ref.isEmpty ? "\(i)" : "\(ref)/\(i)", depth + 1); if out.count >= max { return } }
    }
    rec(r, "", 0)
    return out
  }

  func find(ref: String) -> AXUIElement? {
    guard var el = root() else { return nil }
    if ref.isEmpty { return el }
    for part in ref.split(separator: "/") {
      guard let i = Int(part) else { return nil }
      let kids = axChildren(el)
      guard i >= 0 && i < kids.count else { return nil }
      el = kids[i]
    }
    return el
  }

  func render(_ nodes: [Node]) -> String {
    // 只渲染有信息量的：有标签、有值、可按、是窗口或文本
    let interesting: Set<String> = ["AXWindow", "AXButton", "AXTextField", "AXTextArea", "AXStaticText", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuItem", "AXMenuButton", "AXTab", "AXLink", "AXComboBox", "AXSlider", "AXRow", "AXCell", "AXSheet", "AXDialog", "AXToolbar", "AXTabGroup", "AXIncrementor"]
    var L: [String] = []
    for n in nodes where interesting.contains(n.role) || !n.label.isEmpty || !n.value.isEmpty {
      let pos = n.frame.map { "@\(Int($0.midX)),\(Int($0.midY))" } ?? ""
      var line = String(repeating: " ", count: min(n.depth, 12)) + "[\(n.ref)] \(n.role)"
      if !n.label.isEmpty { line += " \"\(n.label)\"" }
      if !n.value.isEmpty { line += " = \"\(n.value)\"" }
      if !n.enabled { line += " (disabled)" }
      line += " \(pos)"
      L.append(line)
    }
    return L.joined(separator: "\n")
  }

  func activate() -> Bool {
    guard let a = app else { return false }
    return a.activate(options: [.activateIgnoringOtherApps])
  }

  // 按标签找：先精确，再包含；可限 role。树的索引会变，标签不会
  func findByLabel(_ label: String, role: String?) -> AXUIElement? {
    let want = label.lowercased()
    let nodes = walk(depth: 14, max: 3000).filter { role == nil || $0.role == role! }
    return (nodes.first { $0.label.lowercased() == want } ?? nodes.first { $0.label.lowercased().contains(want) })?.el
  }

  func act(ref: String, label: String?, role: String?, action: String, value: String?) -> (Bool, String) {
    let found = label.map { findByLabel($0, role: role) } ?? find(ref: ref)
    guard let el = found else { return (false, label != nil ? "找不到标签为「\(label!)」的元素" : "找不到 \(ref)：树变了，重新 gui_tree 或改用 label") }
    switch action {
    case "press":
      let r = AXUIElementPerformAction(el, kAXPressAction as CFString)
      return (r == .success, r == .success ? "pressed \(ref)" : "press 失败（AXError \(r.rawValue)）")
    case "focus":
      let r = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
      return (r == .success, r == .success ? "focused \(ref)" : "focus 失败（AXError \(r.rawValue)）")
    case "setValue":
      let r = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, (value ?? "") as CFTypeRef)
      return (r == .success, r == .success ? "set \(ref)" : "setValue 失败（AXError \(r.rawValue)），试 focus 再 type")
    default: return (false, "action 只能是 press、focus、setValue")
    }
  }

  // 键盘事件只发给目标应用的当前 pid（CGEvent 按 pid 投递），应用退出时绝不退回全局 .cghidEventTap
  func post(_ ev: CGEvent, pid: pid_t) -> Bool {
    guard let a = app, a.processIdentifier == pid else { return false }
    ev.postToPid(pid)
    return true
  }
  // 一个字一个字投；stop 说停就停（用户回来了），目标应用退出也立刻停
  func typeText(_ text: String, stop: () -> Bool = { false }) -> (ok: Bool, typed: Int, stopped: Bool, exited: Bool) {
    guard let target = app else { return (false, 0, false, true) }
    let pid = target.processIdentifier
    var n = 0
    for ch in text.unicodeScalars {
      if stop() { return (false, n, true, false) }
      var c = [UniChar(ch.value & 0xffff)]
      guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true), let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else { return (false, n, false, false) }
      down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c); up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
      guard post(down, pid: pid), post(up, pid: pid) else { return (false, n, false, true) }
      n += 1
      usleep(12_000)
    }
    return (true, n, false, false)
  }
  static let keys: [String: CGKeyCode] = ["return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126, "a": 0, "c": 8, "v": 9, "x": 7, "z": 6, "s": 1, "f": 3, "l": 37, "n": 45, "w": 13, "q": 12, "t": 17, "r": 15, "=": 24, "-": 27]
  func key(_ name: String, modifiers: [String]) -> (ok: Bool, error: String?) {
    guard let code = Desktop.keys[name.lowercased()] else { return (false, "不认识的按键") }
    guard let target = app else { return (false, "\(bundle) 已退出，未发送按键") }
    let pid = target.processIdentifier
    var flags: CGEventFlags = []
    for m in modifiers { switch m.lowercased() { case "cmd", "command": flags.insert(.maskCommand); case "shift": flags.insert(.maskShift); case "alt", "option": flags.insert(.maskAlternate); case "ctrl", "control": flags.insert(.maskControl); default: break } }
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true), let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { return (false, "构造按键事件失败") }
    down.flags = flags; up.flags = flags
    guard post(down, pid: pid) else { return (false, "\(bundle) 已退出，未发送按键") }
    guard post(up, pid: pid) else { return (false, "\(bundle) 已退出，按键未完整送达") }
    return (true, nil)
  }

  // 后置条件：树里有没有一个元素的标签或值含这段文字（可限 role）
  func check(contains: String, role: String?) -> Node? {
    let needle = contains.lowercased()
    return walk(depth: 14, max: 3000).first { (role == nil || $0.role == role!) && ($0.label.lowercased().contains(needle) || $0.value.lowercased().contains(needle)) }
  }
}

func reply(_ id: Any, _ fields: [String: Any]) {
  var o = fields; o["id"] = id
  if let data = try? JSONSerialization.data(withJSONObject: o), var s = String(data: data, encoding: .utf8) { s.append("\n"); try? FileHandle.standardOutput.write(contentsOf: s.data(using: .utf8)!) }
}

// 盯人（闲时接管，2026-11-06）：guard 打开之后只要有过一次真实的键鼠事件，这个进程就不再碰界面（launch、activate、act、type、key 一律回 user-active），
// 打到一半的字也停。读（tree、check、info、idle）照常：daemon 收尾时还要查一次后置条件。合成按键不算人：idleSeconds 逐类型只认真实键鼠。
final class UserGuard {
  private(set) var on = false
  private var since: TimeInterval = 0
  private var tripped = false
  func arm() { on = true; since = ProcessInfo.processInfo.systemUptime; tripped = false }
  func disarm() { on = false; tripped = false }
  var userActive: Bool {
    guard on else { return false }
    if !tripped && idleSeconds() < ProcessInfo.processInfo.systemUptime - since - 0.05 { tripped = true }
    return tripped
  }
}

func runDesktop(bundle: String) {
  let d = Desktop(bundle: bundle)
  let g = UserGuard()
  reply("hello", ["ok": true, "ax": axTrusted(), "bundle": bundle, "running": d.app != nil, "pid": d.app?.processIdentifier ?? 0])
  while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8), let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
    let id: Any = req["id"] ?? 0
    let op = req["op"] as? String ?? ""
    if op == "guard" { if (req["on"] as? Bool) ?? true { g.arm() } else { g.disarm() }; reply(id, ["ok": true, "guard": g.on, "idle": idleSeconds()]); continue }
    if op == "idle" { reply(id, ["ok": true, "idle": idleSeconds(), "user_active": g.userActive, "guard": g.on]); continue }
    if !axTrusted() { reply(id, ["ok": false, "error": "没有辅助功能权限：antevoro perception grant-accessibility"]); continue }
    if (req["bundle"] as? String).map({ $0 != bundle }) ?? false { reply(id, ["ok": false, "error": "这个助手只伺候 \(bundle)"]); continue }
    let touches = op == "launch" || op == "activate" || op == "act" || op == "type" || op == "key"
    if touches && g.userActive { reply(id, ["ok": false, "error": "user-active"]); continue }
    if op != "info" && op != "activate" && d.app == nil {
      if (op == "launch" || op == "tree" || op == "check") && !g.userActive {
        // 命令行工具里 NSWorkspace 的异步打开要跑主循环，这里没有：交给 open(1)，再等它出现在进程表里
        let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/open"); p.arguments = ["-b", bundle]
        try? p.run(); p.waitUntilExit()
        for _ in 0..<40 { if d.app != nil { break }; usleep(250_000) }
        if d.app != nil { usleep(1_000_000) }
      }
      if d.app == nil { reply(id, ["ok": false, "error": "\(bundle) 没在跑，也起不来"]); continue }
    }
    switch op {
    case "info": reply(id, ["ok": true, "running": d.app != nil, "ax": axTrusted(), "name": d.app?.localizedName ?? "", "installed": NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) != nil])
    case "activate": reply(id, ["ok": d.activate()])
    case "launch": reply(id, ["ok": d.app != nil])
    case "tree":
      let nodes = d.walk(depth: req["depth"] as? Int ?? 8, max: req["max"] as? Int ?? 400)
      reply(id, ["ok": true, "count": nodes.count, "tree": d.render(nodes)])
    case "act":
      let (ok, msg) = d.act(ref: req["ref"] as? String ?? "", label: req["label"] as? String, role: req["role"] as? String, action: req["action"] as? String ?? "press", value: req["value"] as? String)
      usleep(250_000)
      reply(id, ["ok": ok, "detail": msg])
    case "type":
      let r = d.typeText(req["text"] as? String ?? "", stop: { g.userActive })
      if r.ok { usleep(200_000) }
      if r.stopped { reply(id, ["ok": false, "error": "user-active", "typed": r.typed]) }
      else if r.exited { reply(id, ["ok": false, "error": "\(bundle) 已退出，停止输入", "typed": r.typed]) }
      else { reply(id, ["ok": r.ok, "detail": r.ok ? "typed" : "type 失败"]) }
    case "key":
      let (ok, err) = d.key(req["key"] as? String ?? "", modifiers: req["modifiers"] as? [String] ?? [])
      if ok { usleep(250_000) }
      reply(id, ok ? ["ok": true, "detail": "sent"] : ["ok": false, "error": err ?? "发送按键失败"])
    case "check":
      if let n = d.check(contains: req["contains"] as? String ?? "", role: req["role"] as? String) { reply(id, ["ok": true, "found": true, "ref": n.ref, "role": n.role, "label": n.label, "value": n.value]) }
      else { reply(id, ["ok": true, "found": false]) }
    default: reply(id, ["ok": false, "error": "不认识的 op \(op)"])
    }
  }
}
