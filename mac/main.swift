// cadgang.app — a WKWebView over the bundled node server.
//
// The whole app is the web UI plus the server that already exists; this shell
// adds what a browser tab cannot: a Finder file association, ⌘O, a Dock icon,
// and a server that starts with the window and dies with it. Port 4477 is
// fixed on purpose: the Claude Code MCP server (.mcp.json) talks to that port,
// so the running app IS the thing Claude authors into. If a dev server already
// owns the port, the app just uses it.

import Cocoa
import WebKit
import UniformTypeIdentifiers
import Sparkle

let PORT = 4477
let BASE = URL(string: "http://127.0.0.1:\(PORT)")!
let EXTS = ["step", "stp", "iges", "igs", "brep", "stl", "obj", "ply", "3mf", "gltf", "glb", "fbx", "dxf", "ai", "cadgang"]
/// What the Default button takes over: every type above but Illustrator's own, which CADgang opens and Illustrator edits.
let DEFAULT_EXTS = EXTS.filter { $0 != "ai" }

/// Files dropped ANYWHERE in the window (toolbar, canvas) open like a Finder
/// double-click. Left to WebKit, a file drop outside the page's own drop zone did nothing.
final class DropWebView: WKWebView {
    var tracer: PathTracer?
    var onFiles: (([URL]) -> Void)?
    /// Trackpad pinch goes to the page as a plain call: since the page sat in PageBox, WebKit's DOM
    /// gesture events stopped arriving. super is not called, so WebKit cannot zoom a second time.
    override func magnify(with e: NSEvent) { evaluateJavaScript("window.cadgangPinch?.(\(e.magnification))") }
    private func files(_ s: NSDraggingInfo) -> [URL] {
        (s.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]) ?? []
    }
    override func draggingEntered(_ s: NSDraggingInfo) -> NSDragOperation { files(s).isEmpty ? super.draggingEntered(s) : .copy }
    override func draggingUpdated(_ s: NSDraggingInfo) -> NSDragOperation { files(s).isEmpty ? super.draggingUpdated(s) : .copy }
    override func prepareForDragOperation(_ s: NSDraggingInfo) -> Bool { files(s).isEmpty ? super.prepareForDragOperation(s) : true }
    override func performDragOperation(_ s: NSDraggingInfo) -> Bool {
        let urls = files(s)
        if urls.isEmpty { return super.performDragOperation(s) }
        onFiles?(urls); return true
    }
}

/// The window's content: the page over the Metal render view (render.swift). Flipped, so the page's
/// viewport rect (top-left origin) is the render view's frame as is.
final class PageBox: NSView {
    override var isFlipped: Bool { true }
    override func magnify(with e: NSEvent) { webIn(window)?.magnify(with: e) }   // a pinch that landed on the box, not the page
}
func webIn(_ win: NSWindow?) -> DropWebView? { win?.contentView?.subviews.lazy.compactMap { $0 as? DropWebView }.first }

final class App: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, NSMenuDelegate {
    var web: DropWebView!            // the first window's page; files that arrive before it is ready wait for it
    var windows: [NSWindow] = []     // one per open file; each page has its own markups, the server tells them apart
    var titleWatch: [NSKeyValueObservation] = []
    var keyWeb: DropWebView { webIn(NSApp.keyWindow) ?? web }
    var node: Process?
    // Sparkle: checks the appcast in Info.plist (SUFeedURL), verifies with SUPublicEDKey, swaps the app in place.
    let updater = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
    var ready = false
    var pending: [String] = []
    var quitting = false             // a quit tears the windows down; that must not look like the user closing them

    func applicationDidFinishLaunching(_ n: Notification) {
        buildMenu()
        let cfg = WKWebViewConfiguration()
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        // The page learns it is inside the app, and can ask the shell for things only a shell can do.
        cfg.userContentController.addUserScript(WKUserScript(source: "window.cadgangDesktop = true", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.userContentController.add(self, name: "cadgang")
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = true   // the page opens a second file with window.open
        // A background tab stays awake (WebKit suspends it by default): a Claude session asking for its screen gets an answer.
        if #available(macOS 14.0, *) { cfg.preferences.inactiveSchedulingPolicy = .none }
        web = makeWindow(cfg)
        NSApp.activate(ignoringOtherApps: true)
        start3dMouse()
        ensureServer { self.load() }
    }
    /// Back in front: if the server went away meanwhile, it comes back before the next click needs it.
    func applicationDidBecomeActive(_ n: Notification) { if ready { ensureServer {} } }

    /// A window around a page. The page sets its own title; files dropped on it open in it.
    /// A tab is narrow: it shows the file's name alone, without the page's "CADgang · " or " · CADgang".
    static func tabTitle(_ page: String?) -> String {
        var t = page ?? ""
        for affix in ["CADgang · ", " · CADgang"] {
            if let r = t.range(of: affix, options: [.caseInsensitive, .anchored]) { t.removeSubrange(r) }
            if let r = t.range(of: affix, options: [.caseInsensitive, .anchored, .backwards]) { t.removeSubrange(r) }
        }
        return (t.isEmpty || t == "view") ? "CADgang" : t   // "view" is the viewer with no file open
    }
    func makeWindow(_ cfg: WKWebViewConfiguration) -> DropWebView {
        let w = DropWebView(frame: .zero, configuration: cfg)
        w.navigationDelegate = self
        w.uiDelegate = self
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1400, height: 900),
                           styleMask: [.titled, .closable, .miniaturizable, .resizable],
                           backing: .buffered, defer: false)
        win.isReleasedWhenClosed = false
        win.title = "CADgang"
        let box = PageBox()
        win.contentView = box
        w.frame = box.bounds; w.autoresizingMask = [.width, .height]
        w.setValue(false, forKey: "drawsBackground")   // the page paints its own paper; under RENDER its viewport is see-through
        box.addSubview(w)
        w.onFiles = { [weak self, weak w] urls in if let w = w { self?.open(urls.map { $0.path }, in: w) } }
        titleWatch.append(w.observe(\.title, options: [.new]) { [weak win] w, _ in win?.title = App.tabTitle(w.title) })
        titleWatch.append(w.observe(\.url, options: [.new]) { [weak self] _, _ in self?.saveWindows() })
        if let key = NSApp.keyWindow {
            win.cascadeTopLeft(from: NSPoint(x: key.frame.minX + 24, y: key.frame.maxY - 24))
        } else {
            win.setFrameAutosaveName("cadgang.main"); win.center()
        }
        windows.append(win)
        NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: win, queue: .main) { [weak self] n in
            self?.windows.removeAll { $0 === (n.object as? NSWindow) }
            self?.saveWindows()
            // AppKit keeps a closed window, and with it the page, its model and the renderer's textures: every window
            // opened and closed in a day stayed in memory until the app quit. So the window is emptied as it closes.
            if let win = n.object as? NSWindow, let w = webIn(win) {
                w.tracer?.stop(); w.tracer?.view.removeFromSuperview(); w.tracer = nil
                w.stopLoading(); w.removeFromSuperview(); win.contentView = nil
            }
        }
        win.makeKeyAndOrderFront(nil)
        return w
    }

    /// The page asked for a window (window.open, target=_blank): give it one, unless it is another site
    /// (a link like vercel.com/account/tokens), which opens in the default browser. WebKit loads the request into the view we return.
    func webView(_ w: WKWebView, createWebViewWith cfg: WKWebViewConfiguration, for nav: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = nav.request.url, u.host != BASE.host { NSWorkspace.shared.open(u); return nil }
        return makeWindow(cfg)
    }

    @objc func showCells(_ s: Any?) { keyWeb.evaluateJavaScript("window.cadgangCells ? cadgangCells() : location.assign('/cells')") }
    @objc func showViewer(_ s: Any?) { keyWeb.load(URLRequest(url: BASE.appendingPathComponent("view"))) }
    @objc func newWindow(_ s: Any?) { makeWindow(web.configuration).load(URLRequest(url: BASE.appendingPathComponent("view"))) }

    func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { true }
    func applicationShouldTerminate(_ s: NSApplication) -> NSApplication.TerminateReply { quitting = true; return .terminateNow }
    func applicationWillTerminate(_ n: Notification) { node?.terminate() }

    // MARK: session

    /// The open files, as the windows' addresses (the page keeps ?open= current), kept on every change
    /// so a quit, a crash or a force quit all come back to the same windows.
    static let SESSION = "cadgang.windows"
    func saveWindows() {
        if quitting { return }
        let urls = windows.compactMap { webIn($0)?.url }.filter { $0.query?.contains("open=") == true }
        if urls.isEmpty { return }   // closing the last window quits: the next launch brings it back, like a crash does
        UserDefaults.standard.set(urls.map { $0.absoluteString }, forKey: Self.SESSION)
    }
    func savedWindows() -> [URL] {
        (UserDefaults.standard.stringArray(forKey: Self.SESSION) ?? []).compactMap { URL(string: $0) }.filter { $0.port == BASE.port }
    }

    // MARK: server

    /// The server is up before `done` runs. Usually it already is; it is not when another copy of the app
    /// (a dev build next to the installed one) owned it and quit, which left this one's pages talking to nothing.
    var serverWaiters: [() -> Void] = []
    func ensureServer(_ then: @escaping () -> Void) {
        serverWaiters.append(then)
        if serverWaiters.count > 1 { return }   // one check at a time: two at once would each start a server
        let done = { let w = self.serverWaiters; self.serverWaiters = []; w.forEach { $0() } }
        health { up in
            if up { done(); return }
            if self.node?.isRunning == true { self.waitForServer(tries: 100, done); return }   // ours, restarting under its supervisor
            let res = Bundle.main.resourceURL!
            let p = Process()
            p.executableURL = res.appendingPathComponent("node")
            p.arguments = [res.appendingPathComponent("app/src/server/supervise.js").path]
            let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("cadgang")
            try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
            var env = ProcessInfo.processInfo.environment
            env["CADGANG_DESKTOP"] = "1"
            env["CADGANG_PORT"] = String(PORT)
            env["CADGANG_DATA"] = support.path   // markups and the last screen
            env["CADGANG_CELLS"] = support.appendingPathComponent("cells.json").path   // the cell stack until a project is set
            p.environment = env
            p.currentDirectoryURL = support
            // What the server says (an API error's stack, a crash and restart) goes to ~/Library/Logs/cadgang/server.log:
            // an app opened from the Finder has no terminal to say it to. One old log is kept once this one passes 2 MB.
            let logs = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0].appendingPathComponent("Logs/cadgang")
            let log = logs.appendingPathComponent("server.log"), old = logs.appendingPathComponent("server.log.1")
            try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
            if ((try? FileManager.default.attributesOfItem(atPath: log.path)[.size] as? Int) ?? 0) > 2_000_000 {
                try? FileManager.default.removeItem(at: old); try? FileManager.default.moveItem(at: log, to: old)
            }
            if !FileManager.default.fileExists(atPath: log.path) { FileManager.default.createFile(atPath: log.path, contents: nil) }
            if let h = try? FileHandle(forWritingTo: log) {
                h.seekToEndOfFile(); h.write("--- cadgang \(Bundle.main.infoDictionary?["CFBundleShortVersionString"] ?? "") started \(ISO8601DateFormatter().string(from: Date()))\n".data(using: .utf8)!)
                p.standardOutput = h; p.standardError = h
            } else { p.standardOutput = FileHandle.standardOutput; p.standardError = FileHandle.standardError }
            do { try p.run() } catch {
                self.fail("Could not start the bundled server: \(error.localizedDescription)"); return
            }
            self.node = p
            self.waitForServer(tries: 100, done)
        }
    }

    func waitForServer(tries: Int, _ done: @escaping () -> Void) {
        health { up in
            if up { done() }
            else if tries == 0 { self.fail("The server did not answer on port \(PORT).") }
            else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.waitForServer(tries: tries - 1, done) } }
        }
    }

    func health(_ done: @escaping (Bool) -> Void) {
        var req = URLRequest(url: BASE.appendingPathComponent("api/health"), timeoutInterval: 1)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            DispatchQueue.main.async { done((resp as? HTTPURLResponse)?.statusCode == 200) }
        }.resume()
    }

    func load() {
        let saved = savedWindows()
        web.load(URLRequest(url: saved.first ?? BASE.appendingPathComponent("view")))
        for u in saved.dropFirst() { makeWindow(web.configuration).load(URLRequest(url: u)) }
    }

    func fail(_ msg: String) {
        let a = NSAlert(); a.messageText = "CADgang"; a.informativeText = msg; a.runModal()
        NSApp.terminate(nil)
    }

    // MARK: files

    // Finder, ⌘O and the Dock hand files to the key window's page; it opens them there if it is
    // empty, otherwise in a new window. Before the first page is up they wait.
    func application(_ app: NSApplication, open urls: [URL]) {
        if ready { open(urls.map { $0.path }, in: keyWeb) } else { pending += urls.map { $0.path } }
    }

    /// WebKit's content process died under the page (GPU memory, mostly): reload it; the address still names the files.
    func webViewWebContentProcessDidTerminate(_ w: WKWebView) { w.reload() }

    func webView(_ w: WKWebView, didFinish nav: WKNavigation!) {
        guard w === web, !ready else { return }
        ready = true
        if !pending.isEmpty { let p = pending; pending = []; open(p, in: web) }
    }

    func open(_ paths: [String], in w: WKWebView) {
        let json = String(data: try! JSONSerialization.data(withJSONObject: paths), encoding: .utf8)!
        ensureServer { [weak w] in w?.evaluateJavaScript("window.cadgangOpen ? cadgangOpen(\(json)) : (location.href = '/view?open=' + encodeURIComponent(\(json).join('|')))") }
    }

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard let body = m.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
        if cmd == "defaultApp" { makeDefaultViewer() }
        if cmd == "recent", let list = body["list"] as? [[String]] { UserDefaults.standard.set(list, forKey: Self.RECENT); UserDefaults.standard.set(body["titles"] as? [String] ?? [], forKey: Self.RECENT + ".titles") }   // the page's RECENT list, mirrored for the File menu
        if cmd == "raise", let w = m.webView { w.window?.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }   // the window that already has the file asked for
        if cmd.hasPrefix("render"), let w = m.webView as? DropWebView { render(cmd, body, in: w) }
        // Full scale: how many millimetres a point of this window's screen is, by the display's own word (0 when it has none).
        if cmd == "fullScale", let w = m.webView {
            let s = w.window?.screen ?? NSScreen.main
            let id = s?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID ?? CGMainDisplayID()
            let pt = s?.frame.width ?? 0
            w.evaluateJavaScript("window.cadgangFullScale?.(\(pt > 0 ? CGDisplayScreenSize(id).width / pt : 0))")
        }
        // AirDrop the ?follow link: the sheet lists nearby devices; the iPad opens it in Safari.
        if cmd == "airdrop", let s = body["url"] as? String, let u = URL(string: s) { NSSharingService(named: .sendViaAirDrop)?.perform(withItems: [u]) }
        // The page's clipboard API refuses after an await (the click's activation is spent), so the shell copies.
        // Save project: the Save panel picks the path; the page then sends the bytes to the server, which writes them.
        if cmd == "saveProject", let w = m.webView {
            let panel = NSSavePanel()
            panel.allowedFileTypes = ["cadgang"]
            panel.nameFieldStringValue = body["name"] as? String ?? "project.cadgang"
            if let d = body["dir"] as? String, !d.isEmpty { panel.directoryURL = URL(fileURLWithPath: d) }
            panel.begin { r in
                guard r == .OK, let u = panel.url, let data = try? JSONSerialization.data(withJSONObject: [u.path]), let json = String(data: data, encoding: .utf8) else { return }
                w.evaluateJavaScript("window.cadgangSaveTo?.(\(json)[0])")
            }
        }
        // Save a picture (CAPTURE, Save screenshot): a web view has no downloads, so the Save panel picks the path and the shell writes the PNG.
        if cmd == "savePng", let w = m.webView, let b64 = body["png"] as? String, let png = Data(base64Encoded: b64) {
            let panel = NSSavePanel()
            panel.allowedFileTypes = ["png"]
            panel.nameFieldStringValue = body["name"] as? String ?? "cadgang.png"
            panel.begin { r in
                guard r == .OK, let u = panel.url else { return }
                do { try png.write(to: u) } catch { NSSound.beep(); return }
                if let data = try? JSONSerialization.data(withJSONObject: [u.path]), let json = String(data: data, encoding: .utf8) { w.evaluateJavaScript("window.cadgangSaved?.(\(json)[0])") }
            }
        }
        if cmd == "copy", let s = body["text"] as? String { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(s, forType: .string) }
    }

    /// RENDER: the page drives a PathTracer that sits under it (render.swift).
    func render(_ cmd: String, _ body: [String: Any], in w: DropWebView) {
        if cmd == "render" { w.tracer?.stop(); return }
        // CAPTURE with Render on: the ray-traced picture is the shell's, not the page's, so the page asks for it here,
        // at the window's size like the page's own capture.
        if cmd == "renderShot" {
            guard let t = w.tracer else { w.evaluateJavaScript("window.cadgangRenderShot?.(null)"); return }
            t.png(size: w.convertToBacking(w.bounds).size, progress: { [weak w] n, want in w?.evaluateJavaScript("window.cadgangRenderShotProgress?.(\(n), \(want))") }) { [weak w] shot in
                if let shot { w?.evaluateJavaScript("window.cadgangRenderShot?.('\(shot.data.base64EncodedString())', \(shot.width), \(shot.height))") }
                else { w?.evaluateJavaScript("window.cadgangRenderShot?.(null)") }
            }
            return
        }
        if w.tracer == nil, let box = w.superview {
            guard let t = PathTracer(frame: .zero) else { w.evaluateJavaScript("window.cadgangNativeRender?.(false)"); return }
            box.addSubview(t.view, positioned: .below, relativeTo: w)
            w.tracer = t
        }
        guard let t = w.tracer else { return }
        if cmd == "renderScene",
           let v = (body["verts"] as? String).flatMap({ Data(base64Encoded: $0) }), let i = (body["idx"] as? String).flatMap({ Data(base64Encoded: $0) }),
           let tr = (body["tri"] as? String).flatMap({ Data(base64Encoded: $0) }), let mats = body["mats"] as? [[Double]] {
            t.setScene(verts: v, idx: i, tri: tr, mats: mats, cap: (body["cap"] as? [Double]) ?? [0.04, 0.04, 0.04], bg: (body["bg"] as? [Double]) ?? [1, 1, 1], sky: body["sky"] as? [[Double]], floor: body["floor"] as? [Double],
                       uv: (body["uv"] as? String).flatMap { Data(base64Encoded: $0) }, pngs: ((body["pngs"] as? [String]) ?? []).compactMap { Data(base64Encoded: $0) }, lights: (body["lights"] as? [[Double]]) ?? [])
        }
        if cmd == "renderCam" { t.setCamera(body) }
    }

    /// Become the Finder's app for every extension the viewer reads. One LaunchServices
    /// call per type; the page gets a one-line verdict.
    func makeDefaultViewer() {
        let group = DispatchGroup(); var failed: [String] = []
        for ext in DEFAULT_EXTS {
            // Every type claiming the extension: another app's own 3MF type, the public one, a dynamic one.
            let types = UTType.types(tag: ext, tagClass: .filenameExtension, conformingTo: nil)
            if types.isEmpty { failed.append(ext); continue }
            var ok = 0; let sub = DispatchGroup()
            for t in types {
                sub.enter()
                NSWorkspace.shared.setDefaultApplication(at: Bundle.main.bundleURL, toOpen: t) { err in if err == nil { ok += 1 }; sub.leave() }
            }
            group.enter(); sub.notify(queue: .main) { if ok == 0 { failed.append(ext) }; group.leave() }
        }
        group.notify(queue: .main) {
            let msg = failed.isEmpty ? "CADgang is now the default app for \(DEFAULT_EXTS.count) CAD file types"
                                     : "Could not take over: \(failed.joined(separator: ", "))"
            let json = String(data: try! JSONSerialization.data(withJSONObject: [msg, !failed.isEmpty]), encoding: .utf8)!
            self.keyWeb.evaluateJavaScript("window.cadgangNotify && cadgangNotify(...\(json))")
        }
    }

    @objc func saveProject(_ s: Any?) { keyWeb.evaluateJavaScript("window.cadgangSave?.(false)") }
    @objc func saveProjectAs(_ s: Any?) { keyWeb.evaluateJavaScript("window.cadgangSave?.(true)") }

    // File › Open Recent: the page's own list (view.js remember), sent over on every open.
    static let RECENT = "cadgang.recent"
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let list = (UserDefaults.standard.array(forKey: Self.RECENT) as? [[String]]) ?? []
        let titles = UserDefaults.standard.stringArray(forKey: Self.RECENT + ".titles") ?? []   // the page's names (web/recent.js)
        for (i, paths) in list.enumerated() {
            let item = NSMenuItem(title: titles.count == list.count ? titles[i] : paths.map { ($0 as NSString).lastPathComponent }.joined(separator: " + "), action: #selector(openRecent(_:)), keyEquivalent: "")
            item.representedObject = paths
            item.toolTip = paths.joined(separator: "\n")
            menu.addItem(item)
        }
        if list.isEmpty { menu.addItem(withTitle: "No Recent Files", action: nil, keyEquivalent: "") }
        menu.addItem(.separator())
        menu.addItem(withTitle: "Clear Menu", action: #selector(clearRecent(_:)), keyEquivalent: "")
    }
    @objc func openRecent(_ s: NSMenuItem) { if let paths = s.representedObject as? [String] { application(NSApp, open: paths.map { URL(fileURLWithPath: $0) }) } }
    @objc func clearRecent(_ s: Any?) { UserDefaults.standard.removeObject(forKey: Self.RECENT); keyWeb.evaluateJavaScript("window.cadgangClearRecent?.()") }

    @objc func openDocument(_ s: Any?) {
        let p = NSOpenPanel()
        p.allowsMultipleSelection = true
        p.allowedFileTypes = EXTS
        if p.runModal() == .OK { application(NSApp, open: p.urls) }
    }


    // The v1 page still asks with confirm(); without these a WKWebView answers silently.
    func webView(_ w: WKWebView, runJavaScriptAlertPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert(); a.messageText = m; a.runModal(); completionHandler()
    }
    func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert(); a.messageText = m; a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
        completionHandler(a.runModal() == .alertFirstButtonReturn)
    }
    func webView(_ w: WKWebView, runJavaScriptTextInputPanelWithPrompt p: String, defaultText: String?, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let a = NSAlert(); a.messageText = p; a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24)); field.stringValue = defaultText ?? ""
        a.accessoryView = field
        completionHandler(a.runModal() == .alertFirstButtonReturn ? field.stringValue : nil)
    }

    // <input type=file> inside the page
    func webView(_ w: WKWebView, runOpenPanelWith p: WKOpenPanelParameters, initiatedByFrame f: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = p.allowsMultipleSelection
        panel.begin { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    // MARK: menu

    func buildMenu() {
        let main = NSMenu()
        let app = NSMenuItem(); main.addItem(app)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About CADgang", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        let check = NSMenuItem(title: "Check for Updates…", action: #selector(SPUStandardUpdaterController.checkForUpdates(_:)), keyEquivalent: "")
        check.target = updater
        appMenu.addItem(check)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide CADgang", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h").keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit CADgang", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        app.submenu = appMenu

        let file = NSMenuItem(); main.addItem(file)
        let fileMenu = NSMenu(title: "File")
        fileMenu.addItem(withTitle: "New Window", action: #selector(newWindow(_:)), keyEquivalent: "n")
        fileMenu.addItem(withTitle: "Open…", action: #selector(openDocument(_:)), keyEquivalent: "o")
        let recent = NSMenuItem(title: "Open Recent", action: nil, keyEquivalent: "")
        recent.submenu = NSMenu(title: "Open Recent"); recent.submenu!.delegate = self
        fileMenu.addItem(recent)
        fileMenu.addItem(withTitle: "Save Project", action: #selector(saveProject(_:)), keyEquivalent: "s")
        fileMenu.addItem(withTitle: "Save Project As…", action: #selector(saveProjectAs(_:)), keyEquivalent: "S")
        fileMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        file.submenu = fileMenu

        let edit = NSMenuItem(); main.addItem(edit)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        edit.submenu = editMenu

        let view = NSMenuItem(); main.addItem(view)
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Viewer", action: #selector(showViewer(_:)), keyEquivalent: "1").keyEquivalentModifierMask = [.command, .shift]
        viewMenu.addItem(withTitle: "Cells", action: #selector(showCells(_:)), keyEquivalent: "2").keyEquivalentModifierMask = [.command, .shift]
        viewMenu.addItem(withTitle: "Reload", action: #selector(WKWebView.reload(_:)), keyEquivalent: "r")
        view.submenu = viewMenu

        let win = NSMenuItem(); main.addItem(win)
        let winMenu = NSMenu(title: "Window")
        winMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        win.submenu = winMenu
        NSApp.windowsMenu = winMenu
        NSApp.mainMenu = main
    }
}

// A 3D mouse (a 3Dconnexion SpaceMouse) through the driver's own client framework, loaded at run time: a Mac without
// the driver just has no 3D mouse. Registered under the app's signature and name, the driver sends reports only while
// cadgang is in front. Each goes to the key window's page: cadgang3dMouse(x, y, z, rx, ry, rz) for the puck and
// cadgang3dButton(n) for a button going down (web/orbitinput.js, web/view.js).
var mouse3dButtons: UInt32 = 0
func start3dMouse() {
    guard let lib = dlopen("/Library/Frameworks/3DconnexionClient.framework/3DconnexionClient", RTLD_NOW),
          let set = dlsym(lib, "SetConnexionHandlers"), let reg = dlsym(lib, "RegisterConnexionClient") else { return }
    typealias Msg = @convention(c) (UInt32, UInt32, UnsafeMutableRawPointer?) -> Void
    typealias Dev = @convention(c) (UInt32) -> Void
    typealias SetFn = @convention(c) (Msg, Dev, Dev, Bool) -> Int16
    typealias RegFn = @convention(c) (UInt32, UnsafePointer<UInt8>?, UInt16, UInt32) -> UInt16
    // ConnexionDeviceState (ConnexionClient.h, packed to 2 bytes): command at 4, axis[6] at 30, buttons at 44.
    let onMsg: Msg = { _, type, arg in
        guard type == 0x33645352, let s = UnsafeRawPointer(arg) else { return }   // kConnexionMsgDeviceState
        let cmd = s.loadUnaligned(fromByteOffset: 4, as: UInt16.self)
        if cmd == 3 {   // kConnexionCmdHandleAxis
            let a = (0..<6).map { String(s.loadUnaligned(fromByteOffset: 30 + 2 * $0, as: Int16.self)) }.joined(separator: ",")
            DispatchQueue.main.async { if NSApp.isActive { delegate.keyWeb.evaluateJavaScript("window.cadgang3dMouse?.(\(a))") } }
        } else if cmd == 2 {   // kConnexionCmdHandleButtons
            let b = s.loadUnaligned(fromByteOffset: 44, as: UInt32.self)
            DispatchQueue.main.async {
                let down = b & ~mouse3dButtons; mouse3dButtons = b
                if down != 0 && NSApp.isActive { delegate.keyWeb.evaluateJavaScript("window.cadgang3dButton?.(\(down.trailingZeroBitCount + 1))") }
            }
        }
    }
    guard unsafeBitCast(set, to: SetFn.self)(onMsg, { _ in }, { _ in }, true) == 0 else { return }
    let name: [UInt8] = [7] + Array("cadgang".utf8)   // a Pascal string: the executable's name
    // 'cdgg' is Info.plist's CFBundleSignature; mode 1 takes the device over (kConnexionClientModeTakeOver), mask: everything.
    let id = unsafeBitCast(reg, to: RegFn.self)(0x63646767, name, 1, 0x3FFF)
    NSLog("3D mouse: driver client %d", Int(id))
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
