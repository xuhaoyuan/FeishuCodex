import AppKit
import SwiftUI

@MainActor enum DiagnosisViewTests {
    static func run() throws {
        _ = NSApplication.shared
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }

        var layouts = 0
        func check(_ sheet: DiagnosisSheet) {
            let host = NSHostingController(rootView: sheet)
            let size = host.sizeThatFits(in: CGSize(width: 760, height: 555))
            precondition(size.width <= 525 && size.height > 0 && size.height <= 530,
                         "Diagnosis sheet overflow: \(size)")
            layouts += 1
        }
        check(DiagnosisSheet())
        var draft = DiagnosisSheet.Draft()
        precondition(draft.scope.engine == .both && draft.scope.channel == .both)
        precondition(!draft.preview && draft.copied == nil)
        for engine in DiagnosisScope.EngineChoice.allCases {
            for channel in DiagnosisScope.ChannelChoice.allCases {
                draft.scope = DiagnosisScope(engine: engine, channel: channel)
                draft.preview = true
                draft.copy(to: board)
                let copied = board.string(forType: .string) ?? ""
                precondition(draft.copied == true && copied == draft.scope.prompt)
                precondition(copied.contains("--engine " + engine.rawValue))
                precondition(copied.contains("--channel " + channel.rawValue))
                check(DiagnosisSheet(draft: draft))
                draft.scope.channel = channel == .both ? .wechat : .both
                precondition(draft.copied == nil && draft.preview)
                draft.copy(to: board)
                draft.scope.engine = engine == .both ? .codex : .both
                precondition(draft.copied == nil && draft.preview)
            }
        }
        draft.copied = false
        check(DiagnosisSheet(draft: draft))
        print("PASS · AI diagnosis sheet defaults, scoped copy, selection reset and \(layouts) layouts")
    }
}
