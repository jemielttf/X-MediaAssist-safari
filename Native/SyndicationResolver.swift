import Foundation
import WebKit

/// The only data allowed out of the embed. Never forward arbitrary page objects to Safari.
enum SyndicationResponse {
    static func failure(_ code: String) -> [String: Any] {
        ["ok": false, "errorCode": code]
    }

    static func isPostID(_ id: String) -> Bool {
        (1...20).contains(id.utf8.count) && id.first != "0" && id.utf8.allSatisfy { (48...57).contains($0) }
    }

    static func isEmbed(_ url: URL?, postID: String) -> Bool {
        guard let url, url.scheme == "https", url.host == "platform.twitter.com",
              url.user == nil, url.password == nil, url.port == nil || url.port == 443,
              url.path == "/embed/Tweet.html",
              let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }

        return query.filter { $0.name == "id" }.map(\.value) == [postID]
    }

    static func parse(_ body: Any, postID: String) -> [String: Any] {
        let invalid = failure("post_response_invalid")
        guard let message = body as? [String: Any] else { return invalid }

        if let status = message["status"] as? Int, (400...599).contains(status) {
            return ["ok": false, "errorCode": "post_http", "httpStatus": status]
        }
        if message["error"] as? String == "network" { return failure("post_network_failed") }
        if message["error"] as? String == "unavailable" { return failure("post_unavailable") }

        guard message["id_str"] as? String == postID,
              let items = message["mediaDetails"] as? [[String: Any]], items.count <= 4 else { return invalid }

        let name = message["author"] as? String ?? ""
        let author = name.range(of: #"^[A-Za-z0-9_]{1,15}\z"#, options: .regularExpression) == nil ? "x" : name
        var media: [[String: Any]] = []

        for item in items {
            guard let type = item["type"] as? String else { return invalid }
            if type == "photo" {
                media.append(["type": type]) // Preserve original media indexes.
                continue
            }

            guard type == "video" || type == "animated_gif",
                  let variants = item["variants"] as? [[String: Any]], variants.count <= 32 else { return invalid }

            let mp4s: [[String: Any]] = variants.compactMap { variant in
                guard variant["content_type"] as? String == "video/mp4",
                      let raw = variant["url"] as? String, raw.utf8.count <= 4096,
                      let url = URL(string: raw), MediaDownloadRequest.isAllowedURL(url) else { return nil }

                let bitrate = max(0, variant["bitrate"] as? Int ?? 0)
                return ["content_type": "video/mp4", "url": raw, "bitrate": bitrate]
            }
            media.append(["type": type, "video_info": ["variants": mp4s]])
        }

        let post: [String: Any] = ["id_str": postID, "user": ["screen_name": author], "mediaDetails": media]
        return ["ok": true, "post": post]
    }
}

/// One cookie-free official embed per lookup. The page has no native save or file access.
@MainActor
final class SyndicationResolver: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    private static var active = [String: SyndicationResolver]()
    private let postID: String
    private var completion: (([String: Any]) -> Void)?
    private var view: WKWebView?

    private init(postID: String, completion: @escaping ([String: Any]) -> Void) {
        self.postID = postID
        self.completion = completion
    }

    static func resolve(_ postID: String, completion: @escaping ([String: Any]) -> Void) {
        guard SyndicationResponse.isPostID(postID) else {
            return completion(SyndicationResponse.failure("invalid_request"))
        }
        guard active.count < 3, active[postID] == nil else {
            return completion(SyndicationResponse.failure("busy"))
        }

        let resolver = SyndicationResolver(postID: postID, completion: completion)
        active[postID] = resolver
        resolver.start()
    }

    // Deny other network traffic, including playback, images and analytics.
    private static let rules = #"""
    [
      {"trigger":{"url-filter":".*"},"action":{"type":"block"}},
      {"trigger":{"url-filter":"^https://platform[.]twitter[.]com/","resource-type":["document","script","style-sheet"]},"action":{"type":"ignore-previous-rules"}},
      {"trigger":{"url-filter":"^https://cdn[.]syndication[.]twimg[.]com/tweet-result[?]","resource-type":["fetch"]},"action":{"type":"ignore-previous-rules"}}
    ]
    """#

    private func start() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
            self?.fail("post_timeout")
        }

        WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "XMediaAssist-embed", encodedContentRuleList: Self.rules
        ) { [weak self] list, error in
            guard let self, self.completion != nil else { return }
            guard let list, error == nil else { return self.fail("embed_failed") }

            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .nonPersistent()
            configuration.mediaTypesRequiringUserActionForPlayback = .all
            configuration.userContentController.add(list)
            configuration.websiteDataStore.httpCookieStore.setCookiePolicy(.disallow) { [weak self] in
                self?.load(configuration)
            }
        }
    }

    private func load(_ configuration: WKWebViewConfiguration) {
        guard completion != nil else { return }

        let controller = configuration.userContentController
        controller.add(self, name: "postMetadata")
        controller.addUserScript(WKUserScript(source: observer, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 560, height: 800), configuration: configuration)
        view = webView
        webView.navigationDelegate = self
        webView.loadHTMLString("""
            <!doctype html><meta name="referrer" content="no-referrer"><div id="post"></div>
            <script>function failed() { window.webkit.messageHandlers.postMetadata.postMessage("failed"); }</script>
            <script src="https://platform.twitter.com/widgets.js" onerror="failed()"></script>
            <script>
              twttr.ready(t => t.widgets.createTweet("\(postID)", document.getElementById("post"),
                  {dnt: true, conversation: "none", lang: "ja"}).then(element => {
                    if (!element) failed();
                  }).catch(failed));
            </script>
            """, baseURL: nil)
    }

    // Observe the embed's own public response without changing its request or reading cookies.
    private var observer: String {
        #"""
        (() => {
          if (location.origin !== "https://platform.twitter.com" || location.pathname !== "/embed/Tweet.html") return;
          const id = "\#(postID)";
          if (new URL(location.href).searchParams.get("id") !== id) return;
          const report = data => window.webkit.messageHandlers.postMetadata.postMessage(data);
          function matches(address) {
            const url = new URL(address, location.href);
            return url.origin === "https://cdn.syndication.twimg.com" && url.pathname === "/tweet-result" &&
              url.searchParams.get("id") === id;
          }

          const open = XMLHttpRequest.prototype.open;
          XMLHttpRequest.prototype.open = function(...args) {
            const result = Reflect.apply(open, this, args);
            if (!matches(args[1])) return result;
            this.addEventListener("error", () => report({error: "network"}), {once: true});
            this.addEventListener("load", () => {
              if (!matches(this.responseURL)) return report("invalid");
              if (this.status !== 200) return report({status: this.status});
              try {
                const post = this.responseType === "json" ? this.response : JSON.parse(this.responseText);
                if (!post?.id_str) return report({error: "unavailable"});
                const items = post.mediaDetails ?? [];
                if (post.id_str !== id || !Array.isArray(items) || items.length > 4) return report("invalid");
                const mediaDetails = items.map(item => ({
                  type: item.type,
                  variants: (item.video_info?.variants ?? []).filter(v => v.content_type === "video/mp4")
                    .map(({url, bitrate, content_type}) => ({url, bitrate: bitrate ?? 0, content_type}))
                }));
                report({id_str: id, author: post.user?.screen_name ?? "", mediaDetails});
              } catch {
                report("invalid");
              }
            }, {once: true});
            return result;
          };
        })();
        """#
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let view, message.webView === view else { return }
        let frame = message.frameInfo
        if frame.isMainFrame {
            if message.body as? String == "failed" { fail("embed_failed") }
            return
        }

        guard frame.securityOrigin.protocol == "https", frame.securityOrigin.host == "platform.twitter.com",
              SyndicationResponse.isEmbed(frame.request.url, postID: postID) else { return }

        finish(SyndicationResponse.parse(message.body, postID: postID))
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        let allowed = url?.absoluteString == "about:blank" ||
            (action.targetFrame?.isMainFrame == false && SyndicationResponse.isEmbed(url, postID: postID))
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        fail("embed_failed")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        fail("embed_failed")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        fail("embed_failed")
    }

    private func fail(_ code: String) {
        finish(SyndicationResponse.failure(code))
    }

    private func finish(_ reply: [String: Any]) {
        guard let completion else { return }
        self.completion = nil
        view?.navigationDelegate = nil
        view?.configuration.userContentController.removeScriptMessageHandler(forName: "postMetadata")
        view?.stopLoading()
        view = nil
        Self.active.removeValue(forKey: postID)
        completion(reply)
    }
}
