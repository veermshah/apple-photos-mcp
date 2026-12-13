// PhotosSync.app launcher. Spawns (does not exec) the venv's Python running photos_sync, so macOS
// attributes Full Disk Access / Photos permission to this app bundle rather than to Terminal or python.
// SIGTERM/SIGINT/SIGHUP are forwarded to the child so launchd stop/restart never leaves an orphaned daemon.
import Foundation

let resources = Bundle.main.resourcePath ?? ""
let python = (try? String(contentsOfFile: resources + "/python-path", encoding: .utf8))?
    .trimmingCharacters(in: .whitespacesAndNewlines) ?? "/usr/bin/python3"

let task = Process()
task.executableURL = URL(fileURLWithPath: python)
task.arguments = ["-m", "photos_sync.cli"] + Array(CommandLine.arguments.dropFirst())
task.standardInput = FileHandle.standardInput
task.standardOutput = FileHandle.standardOutput
task.standardError = FileHandle.standardError

var sources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler {
        if task.isRunning {
            kill(task.processIdentifier, sig)
            // Give Python a moment to exit cleanly, then make sure it is gone.
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
                if task.isRunning { kill(task.processIdentifier, SIGKILL) }
                exit(0)
            }
        } else {
            exit(0)
        }
    }
    src.resume()
    sources.append(src)
}

task.terminationHandler = { t in exit(t.terminationStatus) }
do {
    try task.run()
} catch {
    FileHandle.standardError.write("PhotosSync: failed to start \(python): \(error)\n".data(using: .utf8)!)
    exit(1)
}
dispatchMain()
