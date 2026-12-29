import AppKit
import WebKit
import CryptoKit
import Security

func allowed(_ url: URL?) -> Bool {
    guard let u = url, u.scheme == "https", u.host?.lowercased() == "desktop.planner.pegasavto.ru",
          u.user == nil, u.password == nil, u.port == nil || u.port == 443 else { return false }
    return true
}

// Проверка совместимости. Ключ и случайный вызов не покидают процесс.
func probeHardware() throws -> Bool {
    guard SecureEnclave.isAvailable else { return false }
    let key = try SecureEnclave.P256.Signing.PrivateKey()
    let challenge = Data(SHA256.hash(data: Data(UUID().uuidString.utf8)))
    return key.publicKey.isValidSignature(try key.signature(for: challenge), for: challenge)
}

func signedRelease() -> Bool {
    guard let team = Bundle.main.object(forInfoDictionaryKey:"PlannerTeam") as? String,
          team.range(of:"^[A-Z0-9]{10}$",options:.regularExpression) != nil else { return false }
    var code: SecCode?
    var requirement: SecRequirement?
    let rule = "anchor apple generic and identifier \"ru.pegasavto.planner.pilot\" and certificate leaf[subject.OU] = \"\(team)\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code,
          SecRequirementCreateWithString(rule as CFString, [], &requirement) == errSecSuccess,
          let requirement else { return false }
    return SecCodeCheckValidity(code, [], requirement) == errSecSuccess
}

func managedIdentity() -> (SecIdentity, String)? {
    var items: CFTypeRef?
    let query: [CFString:Any] = [kSecClass:kSecClassIdentity, kSecReturnRef:true,
        kSecMatchLimit:kSecMatchLimitAll, kSecAttrCanSign:true]
    guard SecItemCopyMatching(query as CFDictionary, &items) == errSecSuccess,
          let identities = items as? [SecIdentity] else { return nil }
    var selected: (SecIdentity, String)?
    for item in identities {
        var cert: SecCertificate?
        var key: SecKey?
        var name: CFString?
        guard SecIdentityCopyCertificate(item,&cert) == errSecSuccess, let cert,
              SecCertificateCopyCommonName(cert,&name) == errSecSuccess,
              name as String? == "Pegas Planner Desktop",
              SecIdentityCopyPrivateKey(item,&key) == errSecSuccess, let key,
              let attrs = SecKeyCopyAttributes(key) as? [CFString:Any],
              attrs[kSecAttrTokenID] as? String == kSecAttrTokenIDSecureEnclave as String,
              attrs[kSecAttrKeySizeInBits] as? Int == 256 else { continue }
        if selected != nil { return nil }
        let hash = SHA256.hash(data:SecCertificateCopyData(cert) as Data)
        selected = (item,hash.map { String(format:"%02x",$0) }.joined())
    }
    return selected
}

@MainActor final class Client: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    var identity: SecIdentity?
    var window: NSWindow!
    var view: WKWebView!
    func applicationDidFinishLaunching(_ notification: Notification) {
        let prompt = NSAlert()
        prompt.messageText = "Пегас-Планер · пилотная версия"
        guard signedRelease() else {
            prompt.informativeText = "Подпись издателя не подтверждена. Обратитесь в ИТ."
            prompt.runModal()
            NSApp.terminate(nil)
            return
        }
        guard let (credential, fingerprint) = managedIdentity() else {
            prompt.informativeText = "Нужен один сертификат Планера в Secure Enclave. Обратитесь в ИТ. Обычный браузер доступен."
            prompt.runModal()
            NSApp.terminate(nil)
            return
        }
        identity = credential
        prompt.informativeText = "Подключиться и зарегистрировать ключ? Сверьте SHA-256 с администратором.\n"+fingerprint
        prompt.addButton(withTitle: "Открыть Планер")
        prompt.addButton(withTitle: "Отмена")
        guard prompt.runModal() == .alertFirstButtonReturn else { NSApp.terminate(nil); return }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsLinkPreview = false
        window = NSWindow(contentRect: NSRect(x:0,y:0,width:1180,height:760),
                          styleMask:[.titled,.closable,.resizable,.miniaturizable],backing:.buffered,defer:false)
        window.title = "Пегас-Планер · пилот · desktop.planner.pegasavto.ru"
        window.contentView = view
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        view.load(URLRequest(url:URL(string:"https://desktop.planner.pegasavto.ru/")!))
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(allowed(action.request.url) && action.targetFrame != nil && !action.shouldPerformDownload ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(allowed(response.response.url) && response.canShowMIMEType ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        if space.authenticationMethod == NSURLAuthenticationMethodClientCertificate,
           !space.isProxy(), space.host.lowercased() == "desktop.planner.pegasavto.ru",
           space.protocol == "https", space.port == 443, challenge.previousFailureCount == 0, let identity {
            completionHandler(.useCredential, URLCredential(identity:identity,certificates:nil,persistence:.forSession))
            return
        }
        completionHandler(challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
            ? .performDefaultHandling : .cancelAuthenticationChallenge, nil)
    }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = String(message.prefix(600))
        alert.runModal()
        completionHandler()
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = String(message.prefix(600))
        alert.addButton(withTitle:"Отмена")
        alert.addButton(withTitle:"Подтвердить")
        completionHandler(alert.runModal() == .alertSecondButtonReturn)
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

if CommandLine.arguments.contains("--test-policy") {
    let rows = try String(contentsOfFile: CommandLine.arguments.last!, encoding:.utf8)
    for row in rows.split(separator:"\n") {
        let pair=row.split(separator:" ",maxSplits:1)
        guard allowed(URL(string:String(pair[1]))) == (pair[0]=="yes") else { fatalError("Policy: "+row) }
    }
    print("macOS policy OK")
} else if CommandLine.arguments.contains("--test-identity") {
    guard signedRelease() else { exit(3) }
    exit(managedIdentity() == nil ? 4 : 0)
} else if CommandLine.arguments.contains("--test-hardware") {
    let ok=(try? probeHardware())==true
    print(ok ? "Secure Enclave OK" : "Secure Enclave unavailable")
    exit(ok ? 0 : 2)
} else {
    MainActor.assumeIsolated {
    let app = NSApplication.shared
    let client = Client()
    app.setActivationPolicy(.regular)
    app.delegate=client
    withExtendedLifetime(client) { app.run() }
    }
}
