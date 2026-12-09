// Tincan for Mac: a small native shell around the Tincan agent (Node) and its local web UI.
// It starts the agent, shows the app in a window, and stays in the menu bar so friends'
// agents can reach yours while the window is closed. Quitting Tincan stops the agent.
import Cocoa
import WebKit
import ServiceManagement

let fm = FileManager.default
let env = ProcessInfo.processInfo.environment
let home = env["TINCAN_HOME"] ?? (NSHomeDirectory() + "/.tincan")
let res = Bundle.main.resourcePath!
let nodePath = res + "/node"
let appDir = res + "/app"

func log(_ s: String) {
  try? fm.createDirectory(atPath: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
  let line = "\(ISO8601DateFormatter().string(from: Date())) app: \(s)\n"
  let f = home + "/app.log"
  if let h = FileHandle(forWritingAtPath: f) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); h.closeFile() }
  else { fm.createFile(atPath: f, contents: line.data(using: .utf8), attributes: [.posixPermissions: 0o600]) }
}

// Apps opened from Finder get a bare PATH. Ask the login shell for the real one, so the agent
// can find `claude` wherever it was installed; fall back to the usual places.
func userPath() -> String {
  var dirs: [String] = []
  let p = Process(); let out = Pipe()
  p.executableURL = URL(fileURLWithPath: "/bin/zsh")
  p.arguments = ["-ilc", "printf '__TC__%s__TC__' \"$PATH\""]
  p.standardOutput = out; p.standardError = FileHandle.nullDevice; p.standardInput = FileHandle.nullDevice
  if (try? p.run()) != nil {
    let deadline = Date().addingTimeInterval(5)
    while p.isRunning && Date() < deadline { usleep(50_000) }
    if p.isRunning { p.terminate() }
    let s = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    let parts = s.components(separatedBy: "__TC__")
    if parts.count >= 3 { dirs = parts[1].split(separator: ":").map(String.init) }
  }
  let h = NSHomeDirectory()
  for d in ["\(h)/.local/bin", "\(h)/.claude/local", "/opt/homebrew/bin", "/usr/local/bin", "\(h)/.npm-global/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] where !dirs.contains(d) { dirs.append(d) }
  return dirs.joined(separator: ":")
}

func readJSON(_ path: String) -> [String: Any]? {
  guard let d = fm.contents(atPath: path) else { return nil }
  return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
}

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate {
  var window: NSWindow!
  var web: WKWebView!
  var status: NSStatusItem!
  var agent: Process?
  var childEnv: [String: String] = [:]
  var loginItem: NSMenuItem!

  func applicationDidFinishLaunching(_ n: Notification) {
    buildMenu()
    buildWindow()
    buildStatusItem()
    showWindow()
    DispatchQueue.global().async { self.boot() }
  }

  // ---------- agent ----------
  func boot() {
    var e: [String: String] = ["PATH": userPath(), "HOME": NSHomeDirectory(), "LANG": env["LANG"] ?? "en_US.UTF-8"]
    for k in ["USER", "LOGNAME", "SHELL", "TMPDIR", "TINCAN_HOME", "CLAUDE_CONFIG_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"] { if let v = env[k] { e[k] = v } }
    childEnv = e
    if readJSON(home + "/identity.json") == nil {
      let first = NSFullUserName().split(separator: " ").first.map(String.init) ?? NSUserName()
      _ = runNode(["cli.js", "init", first], wait: true)
      log("created identity")
    }
    // Start the agent unless one is already running (a Claude Code session may have started it),
    // then wait until it says it is ready: the network is up and its app key is on disk.
    if runningAgentPid() == nil { agent = runNode(["daemon.js"], wait: false) }
    let started = Date()
    var ready = false
    while Date().timeIntervalSince(started) < 30 {
      if agentReady() { ready = true; break }
      // Our copy exited and no other agent is running: it failed (see agent.out).
      if let a = agent, !a.isRunning, runningAgentPid() == nil { break }
      usleep(200_000)
    }
    guard ready, let st = readJSON(home + "/status.json"), let base = st["app"] as? String,
          let token = try? String(contentsOfFile: home + "/ui-token", encoding: .utf8) else {
      log("agent did not start")
      DispatchQueue.main.async { self.fail() }
      return
    }
    let url = URL(string: base + "/#t=" + token.trimmingCharacters(in: .whitespacesAndNewlines))!
    DispatchQueue.main.async { self.web.load(URLRequest(url: url)) }
  }

  // A live agent: its pid exists and it is not on its way out.
  func runningAgentPid() -> Int32? {
    guard let st = readJSON(home + "/status.json"), let pid = st["pid"] as? Int,
          (st["stopping"] as? Bool) != true else { return nil }
    return kill(Int32(pid), 0) == 0 ? Int32(pid) : nil
  }

  func agentReady() -> Bool {
    guard runningAgentPid() != nil, let st = readJSON(home + "/status.json") else { return false }
    return (st["starting"] as? Bool) != true
  }

  @discardableResult
  func runNode(_ args: [String], wait: Bool) -> Process? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: nodePath)
    p.arguments = args
    p.currentDirectoryURL = URL(fileURLWithPath: appDir)
    p.environment = childEnv
    let logFile = home + "/agent.out"
    if !fm.fileExists(atPath: logFile) { fm.createFile(atPath: logFile, contents: nil, attributes: [.posixPermissions: 0o600]) }
    if let h = FileHandle(forWritingAtPath: logFile) { h.seekToEndOfFile(); p.standardOutput = h; p.standardError = h }
    p.standardInput = FileHandle.nullDevice
    do { try p.run() } catch { log("could not run node: \(error)"); return nil }
    if wait { p.waitUntilExit() }
    return p
  }

  func fail() {
    let a = NSAlert()
    a.messageText = "Tincan could not start"
    a.informativeText = "Details are in \(home)/agent.out. Quit Tincan and open it again. If it keeps happening, send that file to whoever gave you Tincan."
    a.runModal()
  }

  func applicationWillTerminate(_ n: Notification) {
    guard let a = agent, a.isRunning else { return }
    a.terminate()
    let deadline = Date().addingTimeInterval(3)
    while a.isRunning && Date() < deadline { usleep(50_000) }
  }

  // ---------- window ----------
  func buildWindow() {
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .nonPersistent()
    web = WKWebView(frame: .zero, configuration: cfg)
    web.uiDelegate = self
    web.navigationDelegate = self
    web.setValue(false, forKey: "drawsBackground")
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1060, height: 720),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Tincan"
    window.minSize = NSSize(width: 760, height: 500)
    window.contentView = web
    window.isReleasedWhenClosed = false
    window.delegate = self
    window.center()
    window.setFrameAutosaveName("TincanMain")
  }

  func showWindow() {
    NSApp.setActivationPolicy(.regular)
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  // Closing the window keeps Tincan running in the menu bar.
  func windowWillClose(_ n: Notification) { NSApp.setActivationPolicy(.accessory) }
  func applicationShouldHandleReopen(_ s: NSApplication, hasVisibleWindows: Bool) -> Bool { showWindow(); return true }

  // Only our own local page may load in the window.
  func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let host = a.request.url?.host ?? ""
    if host == "127.0.0.1" || host == "localhost" || a.request.url?.scheme == "about" { decisionHandler(.allow); return }
    if let u = a.request.url, u.scheme == "https" { NSWorkspace.shared.open(u) }
    decisionHandler(.cancel)
  }

  func webView(_ w: WKWebView, runJavaScriptAlertPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let a = NSAlert(); a.messageText = m; a.beginSheetModal(for: window) { _ in completionHandler() }
  }
  func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let a = NSAlert(); a.messageText = m; a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
    a.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn) }
  }

  // ---------- menus ----------
  func buildStatusItem() {
    status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let img = NSImage(systemSymbolName: "bubble.left.and.bubble.right", accessibilityDescription: "Tincan")
    img?.isTemplate = true
    status.button?.image = img
    let m = NSMenu()
    m.addItem(withTitle: "Open Tincan", action: #selector(open), keyEquivalent: "")
    m.addItem(.separator())
    loginItem = m.addItem(withTitle: "Open at Login", action: #selector(toggleLogin), keyEquivalent: "")
    m.addItem(.separator())
    m.addItem(withTitle: "Quit Tincan", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
    for i in m.items where i.action != #selector(NSApplication.terminate(_:)) { i.target = self }
    m.delegate = self
    status.menu = m
  }

  @objc func open() { showWindow() }

  @objc func toggleLogin() {
    let s = SMAppService.mainApp
    do { if s.status == .enabled { try s.unregister() } else { try s.register() } }
    catch {
      let a = NSAlert(); a.messageText = "Could not change this"
      a.informativeText = "Add Tincan in System Settings → General → Login Items instead."
      a.runModal()
    }
  }

  func buildMenu() {
    let main = NSMenu()
    let appItem = NSMenuItem(); main.addItem(appItem)
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "About Tincan", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Hide Tincan", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Quit Tincan", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = appMenu

    let editItem = NSMenuItem(); main.addItem(editItem)
    let edit = NSMenu(title: "Edit")
    edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    edit.addItem(.separator())
    edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = edit

    let winItem = NSMenuItem(); main.addItem(winItem)
    let win = NSMenu(title: "Window")
    win.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    win.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    winItem.submenu = win
    NSApp.windowsMenu = win
    NSApp.mainMenu = main
  }
}

extension App: NSMenuDelegate {
  func menuWillOpen(_ m: NSMenu) { loginItem.state = SMAppService.mainApp.status == .enabled ? .on : .off }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
