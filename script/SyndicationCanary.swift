import Foundation

/// One JSON reply per post. A structured resolver failure is still a valid reply.
@main
struct SyndicationCanary {
    @MainActor
    static func main() {
        guard CommandLine.arguments.count == 2,
              SyndicationResponse.isPostID(CommandLine.arguments[1]) else {
            FileHandle.standardError.write(Data("Expected one decimal post ID.\n".utf8))
            exit(2)
        }

        SyndicationResolver.resolve(CommandLine.arguments[1]) { reply in
            do {
                let data = try JSONSerialization.data(withJSONObject: reply)
                try FileHandle.standardOutput.write(contentsOf: data)
                exit(0)
            } catch {
                exit(1)
            }
        }

        // WebKit delivers its callbacks on the main run loop. Node bounds the process lifetime.
        RunLoop.main.run()
        exit(1)
    }
}
