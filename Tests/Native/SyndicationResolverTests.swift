import XCTest
@testable import XMediaAssistCore

final class SyndicationResolverTests: XCTestCase {
    private let id = "719944021058060289"
    private let mp4 = "https://video.twimg.com/path/movie.mp4?tag=1"

    func testOnlyAcceptsDecimalPostIDsAndTheRequestedOfficialFrame() {
        XCTAssertTrue(SyndicationResponse.isPostID(id))
        XCTAssertTrue(SyndicationResponse.isPostID(String(repeating: "9", count: 20)))
        for invalid in ["", "0", "01", "1\n", "1.2", "１２", "1\";", String(repeating: "9", count: 21)] {
            XCTAssertFalse(SyndicationResponse.isPostID(invalid))
        }

        let prefix = "https://platform.twitter.com/embed/Tweet.html"
        XCTAssertTrue(SyndicationResponse.isEmbed(URL(string: "\(prefix)?lang=ja&id=\(id)"), postID: id))
        for address in ["\(prefix)?id=1", "\(prefix)?id=\(id)&id=1", "\(prefix)?lang=ja",
                        "https://platform.twitter.com/embed/Other.html?id=\(id)",
                        "https://platform.twitter.com.evil.test/embed/Tweet.html?id=\(id)",
                        "http://platform.twitter.com/embed/Tweet.html?id=\(id)",
                        "https://platform.twitter.com:8443/embed/Tweet.html?id=\(id)"] {
            XCTAssertFalse(SyndicationResponse.isEmbed(URL(string: address), postID: id))
        }
    }

    func testWhitelistsMediaFieldsAndPreservesPositionsAndBitrates() throws {
        let variants: [[String: Any]] = [
            ["content_type": "video/mp4", "url": mp4, "bitrate": 200, "extra": "ignored"],
            ["content_type": "video/mp4", "url": "https://video.twimg.com/other.mp4"],
            ["content_type": "video/mp4", "url": "https://evil.test/fake.mp4", "bitrate": 9999],
            ["content_type": "text/html", "url": mp4],
            ["content_type": "video/mp4", "url": "https://video.twimg.com/a.m3u8"]
        ]
        let input: [String: Any] = [
            "id_str": id, "author": "example", "quoted_tweet": ["id_str": "123"],
            "mediaDetails": [
                ["type": "photo"], ["type": "animated_gif", "variants": variants],
                ["type": "video", "variants": variants]
            ]
        ]
        let reply = SyndicationResponse.parse(input, postID: id)
        XCTAssertEqual(reply["ok"] as? Bool, true)
        XCTAssertTrue(PropertyListSerialization.propertyList(reply, isValidFor: .binary))
        let post = try XCTUnwrap(reply["post"] as? [String: Any])
        XCTAssertNil(post["quoted_tweet"])
        XCTAssertEqual(post["id_str"] as? String, id)
        XCTAssertEqual((post["user"] as? [String: String])?["screen_name"], "example")
        let media = try XCTUnwrap(post["mediaDetails"] as? [[String: Any]])
        XCTAssertEqual(media.compactMap { $0["type"] as? String }, ["photo", "animated_gif", "video"])
        let info = try XCTUnwrap(media[1]["video_info"] as? [String: Any])
        let results = try XCTUnwrap(info["variants"] as? [[String: Any]])
        XCTAssertEqual(results.compactMap { $0["bitrate"] as? Int }, [200, 0])
        XCTAssertEqual(results.first?["url"] as? String, mp4)
        XCTAssertNil(results.first?["extra"])
    }

    func testRejectsForeignMalformedAndOversizedResponses() {
        let photo = ["type": "photo"]
        let inputs: [Any] = [
            "invalid", ["id_str": "123", "mediaDetails": [photo]],
            ["id_str": id, "mediaDetails": Array(repeating: photo, count: 5)],
            ["id_str": id, "mediaDetails": [["type": "video"]]],
            ["id_str": id, "mediaDetails": [["type": "unknown"]]],
            ["id_str": id, "mediaDetails": [["type": "video", "variants": Array(repeating: [:], count: 33)]]],
            ["status": 999]
        ]
        for input in inputs {
            let reply = SyndicationResponse.parse(input, postID: id)
            XCTAssertEqual(reply["errorCode"] as? String, "post_response_invalid")
            XCTAssertNil(reply["post"])
        }
    }

    func testErrorsDoNotBecomeAnEmptyPost() {
        for status in [403, 429, 500] {
            let reply = SyndicationResponse.parse(["status": status], postID: id)
            XCTAssertEqual(reply["errorCode"] as? String, "post_http")
            XCTAssertEqual(reply["httpStatus"] as? Int, status)
            XCTAssertNil(reply["post"])
        }
        for (error, code) in [("network", "post_network_failed"), ("unavailable", "post_unavailable")] {
            let reply = SyndicationResponse.parse(["error": error], postID: id)
            XCTAssertEqual(reply["errorCode"] as? String, code)
        }
    }
}
