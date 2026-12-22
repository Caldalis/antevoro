// antevoro 的感知助手（architecture-v3 §1 感知进程）。免权限层不申请任何系统权限：
// 前台应用切换、睡眠与唤醒、锁屏与解锁来自 NSWorkspace 与分布式通知；键鼠空闲来自 CGEventSource；全屏来自窗口边界；
// 浏览器当前标签只在用户已经授权过 Apple Events 时读（先静默查权限，绝不弹窗）。
// 可选的辅助功能层（用户 antevoro perception grant-accessibility 之后）：前台窗口标题；以及 --desktop 模式下给 agent 配方当手脚（desktop.swift）。
// 输出 NDJSON 到 stdout，一行一个事件；排除名单里的应用在这里就被抹掉，名字和标题都不出进程。
import AppKit
import Foundation
import CoreGraphics
import ApplicationServices
import PDFKit

signal(SIGPIPE, SIG_IGN)

struct Options {
  var sampleMs = 5000
  var excluded: [String] = []
  var browser = true
  var titles = true
  var grantBrowser = false
  var grantAccessibility = false
  var desktop: String? = nil
  var pdfText: String? = nil
  var look = false
  var windowId = false
  var lookApp: String? = nil
  var runningApps = false
  var windows = false
  var tabs = false
}
var opts = Options()
var args = Array(CommandLine.arguments.dropFirst())
while !args.isEmpty {
  let a = args.removeFirst()
  switch a {
  case "--sample-ms": if let v = args.first, let n = Int(v) { opts.sampleMs = n; args.removeFirst() }
  case "--exclude": if let v = args.first { opts.excluded = v.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty }; args.removeFirst() }
  case "--no-browser": opts.browser = false
  case "--grant-browser": opts.grantBrowser = true
  case "--no-titles": opts.titles = false
  case "--grant-accessibility": opts.grantAccessibility = true
  case "--desktop": if let v = args.first { opts.desktop = v; args.removeFirst() }
  case "--pdf-text": if let v = args.first { opts.pdfText = v; args.removeFirst() }
  case "--look": opts.look = true
  case "--window-id": opts.windowId = true
  case "--app": if let v = args.first { opts.lookApp = v; args.removeFirst() }
  case "--running-apps": opts.runningApps = true
  case "--windows": opts.windows = true
  case "--tabs": opts.tabs = true
  default: break
  }
}

let out = FileHandle.standardOutput
let encoder = JSONEncoder()
func writeStdout(_ data: Data) { try? out.write(contentsOf: data) }
func emit(_ kind: String, _ fields: [String: Any] = [:]) {
  var o: [String: Any] = ["ts": ISO8601DateFormatter().string(from: Date()), "kind": kind]
  for (k, v) in fields { o[k] = v }
  if let data = try? JSONSerialization.data(withJSONObject: o), var s = String(data: data, encoding: .utf8) {
    s.append("\n")
    writeStdout(s.data(using: .utf8)!)
  }
}

// 辅助功能权限：只查不问；问只在用户主动要求时（grant-accessibility）
func axTrusted() -> Bool { AXIsProcessTrusted() }
func axPrompt() -> Bool {
  let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
  return AXIsProcessTrustedWithOptions(opts)
}
// 前台应用聚焦窗口的标题（要辅助功能权限）。读不到就算了
func windowTitle(pid: pid_t) -> String? {
  guard axTrusted() else { return nil }
  let app = AXUIElementCreateApplication(pid)
  var win: AnyObject?
  guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &win) == .success, let w = win, CFGetTypeID(w) == AXUIElementGetTypeID() else { return nil }
  var title: AnyObject?
  guard AXUIElementCopyAttributeValue(w as! AXUIElement, kAXTitleAttribute as CFString, &title) == .success, let t = title as? String, !t.isEmpty else { return nil }
  return String(t.prefix(160))
}

// 前台窗口正在编辑的文件（Word、Excel、Pages、Preview 等给 AXDocument，一个 file:// URL）。要辅助功能权限，读不到就算了
func windowDocument(pid: pid_t) -> String? {
  guard axTrusted() else { return nil }
  let app = AXUIElementCreateApplication(pid)
  var win: AnyObject?
  guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &win) == .success, let w = win, CFGetTypeID(w) == AXUIElementGetTypeID() else { return nil }
  var doc: AnyObject?
  guard AXUIElementCopyAttributeValue(w as! AXUIElement, kAXDocumentAttribute as CFString, &doc) == .success, let s = doc as? String, s.hasPrefix("file://") else { return nil }
  return String(s.prefix(1024))
}

func isExcluded(name: String?, bundle: String?) -> Bool {
  let n = (name ?? "").lowercased(), b = (bundle ?? "").lowercased()
  return opts.excluded.contains { !$0.isEmpty && (n == $0 || b == $0 || n.contains($0) || b.hasSuffix("." + $0)) }
}

// 用户自己的键鼠空闲：逐类型取最小。"任意事件"那个计数会被 GUI 执行器投的合成按键清零，逐类型的只认真实键鼠（2026-11-06 实测）
func idleSeconds() -> Double {
  let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown, .keyUp, .flagsChanged, .tabletPointer, .tabletProximity]
  let gestures: [UInt32] = [18, 19, 20, 29, 30, 31]   // 触控板手势：旋转、开始、结束、通用、缩放、轻扫
  return (types + gestures.compactMap { CGEventType(rawValue: $0) }).map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? 0
}

func screenLocked() -> Bool {
  guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
  return (d["CGSSessionScreenIsLocked"] as? Bool) ?? false
}

// 前台应用有没有一扇窗占满某块屏幕：会议、演示、沉浸写作都算专注。只用窗口边界，不要名字，所以不需要屏幕录制权限
func frontIsFullscreen(pid: pid_t) -> Bool {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return false }
  let screens = NSScreen.screens.map { $0.frame }
  for w in list {
    guard (w[kCGWindowOwnerPID as String] as? pid_t) == pid, (w[kCGWindowLayer as String] as? Int) == 0,
          let b = w[kCGWindowBounds as String] as? [String: CGFloat], let width = b["Width"], let height = b["Height"] else { continue }
    for s in screens where abs(width - s.width) < 2 && abs(height - s.height) < 2 { return true }
  }
  return false
}

// 浏览器标签：bundle id → (AppleScript 取标题与 URL)。先用 AEDeterminePermissionToAutomateTarget 静默查，没授权就不碰
let browsers: [String: String] = [
  "com.google.Chrome": "tell application id \"com.google.Chrome\" to if (count of windows) > 0 then get {title, URL} of active tab of front window",
  "com.google.Chrome.canary": "tell application id \"com.google.Chrome.canary\" to if (count of windows) > 0 then get {title, URL} of active tab of front window",
  "com.microsoft.edgemac": "tell application id \"com.microsoft.edgemac\" to if (count of windows) > 0 then get {title, URL} of active tab of front window",
  "com.brave.Browser": "tell application id \"com.brave.Browser\" to if (count of windows) > 0 then get {title, URL} of active tab of front window",
  "company.thebrowser.Browser": "tell application id \"company.thebrowser.Browser\" to if (count of windows) > 0 then get {title, URL} of active tab of front window",
  "com.apple.Safari": "tell application id \"com.apple.Safari\" to if (count of windows) > 0 then get {name, URL} of current tab of front window",
]
struct PermCacheEntry {
  let state: String
  let expiresAt: TimeInterval
}
let PERM_TTL_GRANTED: TimeInterval = 60
let PERM_TTL_RETRY: TimeInterval = 15
var permissionCache: [String: PermCacheEntry] = [:]   // 只做短期缓存；not-running 不缓存
var lastBrowserStates: [String: String] = [:]
var lastBrowserSweep: TimeInterval = 0
var daemonMode = false

func automationPermission(bundle: String, ask: Bool) -> String {
  let now = ProcessInfo.processInfo.systemUptime
  if !ask, let c = permissionCache[bundle], now < c.expiresAt { return c.state }
  var desc = AEAddressDesc()
  let data = bundle.data(using: .utf8)!
  let status: OSErr = data.withUnsafeBytes { (p: UnsafeRawBufferPointer) -> OSErr in
    AECreateDesc(typeApplicationBundleID, p.baseAddress, data.count, &desc)
  }
  guard status == noErr else { return "error" }
  defer { AEDisposeDesc(&desc) }
  let r = AEDeterminePermissionToAutomateTarget(&desc, typeWildCard, typeWildCard, ask)
  let s: String
  switch r {
  case noErr: s = "granted"
  case OSStatus(errAEEventNotPermitted): s = "denied"
  case OSStatus(procNotFound): s = "not-running"
  case -1744: s = "would-prompt"   // errAEEventWouldRequireUserConsent
  default: s = "error:\(r)"
  }
  if s == "not-running" {
    permissionCache.removeValue(forKey: bundle)
  } else {
    let ttl = s == "granted" ? PERM_TTL_GRANTED : PERM_TTL_RETRY
    permissionCache[bundle] = PermCacheEntry(state: s, expiresAt: now + ttl)
  }
  return s
}

func browserPresent(_ bundle: String) -> Bool {
  NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) != nil || !NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty
}

func collectBrowserStates() -> [String: String] {
  var states: [String: String] = [:]
  for b in browsers.keys where browserPresent(b) {
    states[b] = opts.browser ? automationPermission(bundle: b, ask: false) : "off"
  }
  return states
}

func emitBrowsersIfChanged(_ states: [String: String]) {
  guard daemonMode, states != lastBrowserStates else { return }
  lastBrowserStates = states
  emit("browsers", ["browsers": states])
}

func noteBrowserState(bundle: String, state: String) {
  guard daemonMode, lastBrowserStates[bundle] != state else { return }
  guard browserPresent(bundle) else { return }
  lastBrowserStates[bundle] = state
  emit("browsers", ["browsers": lastBrowserStates])
}

func browserTab(bundle: String) -> [String: String]? {
  guard opts.browser, let script = browsers[bundle] else { return nil }
  let perm = automationPermission(bundle: bundle, ask: false)
  noteBrowserState(bundle: bundle, state: perm)
  guard perm == "granted" else { return nil }
  var err: NSDictionary?
  guard let r = NSAppleScript(source: script)?.executeAndReturnError(&err), r.numberOfItems == 2,
        let title = r.atIndex(1)?.stringValue, let url = r.atIndex(2)?.stringValue else {
    if let code = err?[NSAppleScript.errorNumber] as? Int, code == Int(errAEEventNotPermitted) || code == Int(procNotFound) {
      permissionCache.removeValue(forKey: bundle)
      noteBrowserState(bundle: bundle, state: automationPermission(bundle: bundle, ask: false))
    }
    return nil
  }
  return ["title": title, "url": url]
}

// 用户主动要求授权：这时才允许系统弹窗，对每个装了的浏览器问一次。launchd 下权限记在助手自己名下，所以要由在跑的这个进程来问
func grantBrowsers() {
  var states: [String: String] = [:]
  for bundle in browsers.keys where browserPresent(bundle) {
    let r = automationPermission(bundle: bundle, ask: true)
    states[bundle] = r
    emit("grant", ["bundle": bundle, "result": r])
  }
  lastBrowserStates = states
  emit("browsers", ["browsers": states])
}
// web_fetch 抓到的 PDF：PDFKit 取文字，打印到 stdout。不碰任何权限
if let p = opts.pdfText {
  guard let doc = PDFDocument(url: URL(fileURLWithPath: p)) else { try? FileHandle.standardError.write(contentsOf: "not a pdf\n".data(using: .utf8)!); exit(2) }
  writeStdout((doc.string ?? "").data(using: .utf8)!)
  exit(0)
}
// 心智要看某个窗口里的文字（look.swift）：一次一个，读完就走
if opts.look { runLook(bundle: opts.lookApp, excluded: opts.excluded); exit(0) }
if opts.windowId { runWindowId(app: opts.lookApp, excluded: opts.excluded); exit(0) }
// 执行范围设置页要的：正在运行的普通应用（有界面的）。排除名单里的不出进程。一次一个 JSON 数组，读完就走
if opts.runningApps {
  let apps = NSWorkspace.shared.runningApplications
    .filter { $0.activationPolicy == .regular && !isExcluded(name: $0.localizedName, bundle: $0.bundleIdentifier) }
    .compactMap { a -> [String: String]? in
      guard let b = a.bundleIdentifier else { return nil }
      return ["bundle": b, "name": a.localizedName ?? b]
    }
    .sorted { $0["name"]! < $1["name"]! }
  if let data = try? JSONSerialization.data(withJSONObject: apps), let s = String(data: data, encoding: .utf8) { writeStdout(s.data(using: .utf8)!) }
  exit(0)
}
// 主动观察：列屏幕上的窗口标题（需要辅助功能权限）
if opts.windows {
  guard axTrusted() else {
    if let data = try? JSONSerialization.data(withJSONObject: ["kind": "windows", "ok": false, "error": "no-accessibility"]), let s = String(data: data, encoding: .utf8) { writeStdout(s.data(using: .utf8)!) }
    exit(0)
  }
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
    if let data = try? JSONSerialization.data(withJSONObject: ["kind": "windows", "ok": false, "error": "failed"]), let s = String(data: data, encoding: .utf8) { writeStdout(s.data(using: .utf8)!) }
    exit(1)
  }
  var windows: [[String: Any]] = []
  for w in list {
    guard let pid = w[kCGWindowOwnerPID as String] as? pid_t, (w[kCGWindowLayer as String] as? Int) == 0, let bounds = w[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
    let app = NSRunningApplication(processIdentifier: pid)
    let name = app?.localizedName, bundle = app?.bundleIdentifier
    if isExcluded(name: name, bundle: bundle) { continue }
    guard let title = w[kCGWindowName as String] as? String, !title.isEmpty else { continue }
    windows.append(["app": name ?? "", "bundle": bundle ?? "", "title": String(title.prefix(120)), "x": Int(bounds["X"] ?? 0), "y": Int(bounds["Y"] ?? 0), "w": Int(bounds["Width"] ?? 0), "h": Int(bounds["Height"] ?? 0)])
    if windows.count >= 40 { break }
  }
  if let data = try? JSONSerialization.data(withJSONObject: ["kind": "windows", "ok": true, "windows": windows]), let s = String(data: data, encoding: .utf8) { writeStdout(s.data(using: .utf8)!) }
  exit(0)
}
// 主动观察：列浏览器所有标签（每个浏览器一行 JSON）
if opts.tabs {
  for (bundle, _) in browsers {
    guard NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) != nil else { continue }
    let name = NSWorkspace.shared.runningApplications.first { $0.bundleIdentifier == bundle }?.localizedName ?? bundle
    let perm = automationPermission(bundle: bundle, ask: false)
    if perm != "granted" {
      if let data = try? JSONSerialization.data(withJSONObject: ["kind": "tabs", "browser": name, "bundle": bundle, "ok": false, "error": perm]), let s = String(data: data, encoding: .utf8) { writeStdout((s + "\n").data(using: .utf8)!) }
      continue
    }
    let script = bundle.hasPrefix("com.apple.Safari")
      ? "tell application id \"\(bundle)\"\nset r to {}\nset wi to 0\nrepeat with w in windows\nset wi to wi + 1\nset ti to 0\nrepeat with t in tabs of w\nset ti to ti + 1\nset end of r to {wi, ti, ((name of t) as string), ((URL of t) as string)}\nend repeat\nend repeat\nreturn r\nend tell"
      : "tell application id \"\(bundle)\"\nset r to {}\nset wi to 0\nrepeat with w in windows\nset wi to wi + 1\nset ti to 0\nrepeat with t in tabs of w\nset ti to ti + 1\nset end of r to {wi, ti, ((title of t) as string), ((URL of t) as string)}\nend repeat\nend repeat\nreturn r\nend tell"
    var err: NSDictionary?
    guard let result = NSAppleScript(source: script)?.executeAndReturnError(&err) else {
      if let data = try? JSONSerialization.data(withJSONObject: ["kind": "tabs", "browser": name, "bundle": bundle, "ok": false, "error": "applescript-failed"]), let s = String(data: data, encoding: .utf8) { writeStdout((s + "\n").data(using: .utf8)!) }
      continue
    }
    var tabs: [[String: Any]] = []
    if result.numberOfItems > 0 {
      for i in 1...result.numberOfItems {
        guard let item = result.atIndex(i), item.numberOfItems == 4, let win = item.atIndex(1)?.int32Value, let idx = item.atIndex(2)?.int32Value, let title = item.atIndex(3)?.stringValue, let url = item.atIndex(4)?.stringValue else { continue }
        tabs.append(["window": Int(win), "index": Int(idx), "title": String(title.prefix(120)), "url": url])
        if tabs.count >= 80 { break }
      }
    }
    if let data = try? JSONSerialization.data(withJSONObject: ["kind": "tabs", "browser": name, "bundle": bundle, "ok": true, "tabs": tabs]), let s = String(data: data, encoding: .utf8) { writeStdout((s + "\n").data(using: .utf8)!) }
  }
  exit(0)
}
if opts.grantBrowser { grantBrowsers(); exit(0) }
if opts.grantAccessibility { let r = axPrompt(); emit("grant", ["what": "accessibility", "result": r ? "granted" : "prompted"]); exit(0) }
if let bundle = opts.desktop { runDesktop(bundle: bundle); exit(0) }

// stdin 是 daemon 的命令通道：一行一条。grant-browser 让这个进程去弹授权框
// stdin 关了就是 daemon 没了：跟着退出，不留孤儿进程
DispatchQueue.global(qos: .utility).async {
  while let line = readLine(strippingNewline: true) {
    let cmd = line.trimmingCharacters(in: .whitespaces)
    if cmd == "grant-browser" { DispatchQueue.main.async { grantBrowsers() } }
    if cmd == "grant-accessibility" { DispatchQueue.main.async { let r = axPrompt(); emit("grant", ["what": "accessibility", "result": r ? "granted" : "prompted"]) } }
  }
  exit(0)
}

let ws = NSWorkspace.shared
let center = ws.notificationCenter
let dist = DistributedNotificationCenter.default()
var asleep = false
center.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { _ in asleep = true; emit("sleep") }
center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in asleep = false; emit("wake") }
center.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { _ in emit("session_inactive") }
center.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { _ in emit("session_active") }
dist.addObserver(forName: NSNotification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { _ in emit("lock") }
dist.addObserver(forName: NSNotification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main) { _ in emit("unlock") }
center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { n in
  guard let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
  if opts.browser, let b = app.bundleIdentifier, browsers[b] != nil, permissionCache[b]?.state != "granted" {
    permissionCache.removeValue(forKey: b)
  }
  if isExcluded(name: app.localizedName, bundle: app.bundleIdentifier) { emit("front", ["excluded": true]); return }
  emit("front", ["app": app.localizedName ?? "", "bundle": app.bundleIdentifier ?? ""])
}
center.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main) { n in
  guard opts.browser, let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
        let b = app.bundleIdentifier, browsers[b] != nil else { return }
  permissionCache.removeValue(forKey: b)
  noteBrowserState(bundle: b, state: automationPermission(bundle: b, ask: false))
}
center.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { n in
  guard opts.browser, let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
        let b = app.bundleIdentifier, browsers[b] != nil else { return }
  permissionCache.removeValue(forKey: b)
  noteBrowserState(bundle: b, state: automationPermission(bundle: b, ask: false))
}

daemonMode = true
lastBrowserStates = collectBrowserStates()
lastBrowserSweep = ProcessInfo.processInfo.systemUptime
emit("hello", ["pid": ProcessInfo.processInfo.processIdentifier, "sample_ms": opts.sampleMs, "excluded": opts.excluded.count, "browsers": lastBrowserStates, "locked": screenLocked(), "ax": axTrusted()])

func sample() {
  var f: [String: Any] = ["idle_s": Int(idleSeconds()), "locked": screenLocked(), "asleep": asleep, "ax": axTrusted()]
  if let app = ws.frontmostApplication {
    if isExcluded(name: app.localizedName, bundle: app.bundleIdentifier) {
      f["excluded"] = true
    } else {
      f["app"] = app.localizedName ?? ""
      f["bundle"] = app.bundleIdentifier ?? ""
      f["fullscreen"] = frontIsFullscreen(pid: app.processIdentifier)
      if let tab = browserTab(bundle: app.bundleIdentifier ?? "") { f["tab"] = tab }
      else if opts.titles, let t = windowTitle(pid: app.processIdentifier) { f["title"] = t }
      if opts.titles, let d = windowDocument(pid: app.processIdentifier) { f["doc"] = d }
    }
  }
  emit("sample", f)
  let nowUptime = ProcessInfo.processInfo.systemUptime
  if opts.browser && nowUptime - lastBrowserSweep >= PERM_TTL_RETRY {
    lastBrowserSweep = nowUptime
    emitBrowsersIfChanged(collectBrowserStates())
  }
}
sample()
Timer.scheduledTimer(withTimeInterval: Double(opts.sampleMs) / 1000.0, repeats: true) { _ in sample() }
signal(SIGTERM) { _ in _exit(0) }
signal(SIGINT) { _ in _exit(0) }
RunLoop.main.run()
