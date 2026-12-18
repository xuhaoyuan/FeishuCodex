import AppKit
import SwiftUI

@MainActor struct DiagnosisSheet: View {
    struct Draft {
        var scope = DiagnosisScope(engine: .both, channel: .both) {
            didSet {
                if scope.engine != oldValue.engine || scope.channel != oldValue.channel {
                    copied = nil
                }
            }
        }
        var preview = false
        var copied: Bool?

        @MainActor mutating func copy(to board: NSPasteboard) {
            copied = scope.copyPrompt(board)
            if copied == false { preview = true }
        }
    }

    @Environment(\.dismiss) private var dismiss
    @State private var draft: Draft

    init(draft: Draft = .init()) {
        _draft = State(initialValue: draft)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 13) {
                Mark(icon: "stethoscope", tint: .blue, size: 42)
                VStack(alignment: .leading, spacing: 4) {
                    Text("AI 环境诊断").font(.title2.bold())
                    Text("让 AI 在这台 Mac 上自动排查问题、尝试修复并重新测试。")
                        .foregroundStyle(.secondary)
                }
            }
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 10) {
                    Text("检查范围").font(.headline)
                    Text("不确定时，两项都保留「全部」即可。").font(.callout).foregroundStyle(.secondary)
                }
                choices("智能体", id: "engine", selection: $draft.scope.engine,
                        options: DiagnosisScope.EngineChoice.allCases, title: \.title)
                choices("聊天应用", id: "channel", selection: $draft.scope.channel,
                        options: DiagnosisScope.ChannelChoice.allCases, title: \.title)
            }
            handoff
            Label("若仍未解决，App 会先询问。经你确认后才会向 GitHub 公开反馈。",
                  systemImage: "lock.shield")
                .font(.callout).foregroundStyle(.secondary).lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
            Divider()
            HStack {
                if draft.copied == true {
                    copyButton
                    Spacer()
                    Button("完成") { dismiss() }
                        .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                        .accessibilityIdentifier("diagnosis.done")
                } else {
                    Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                    Spacer()
                    copyButton.buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                }
            }.controlSize(.large)
        }
        .padding(22).frame(width: 524)
    }

    private func choices<Option: Hashable>(_ label: String, id: String, selection: Binding<Option>,
                                           options: [Option], title: KeyPath<Option, String>) -> some View {
        HStack(spacing: 12) {
            Text(label).frame(width: 60, alignment: .leading)
            HStack(spacing: 4) {
                ForEach(options, id: \.self) { item in
                    let active = selection.wrappedValue == item
                    Button { selection.wrappedValue = item } label: {
                        Text(item[keyPath: title]).fontWeight(active ? .semibold : .regular)
                            .frame(maxWidth: .infinity, minHeight: 30)
                            .background(active ? Color(nsColor: .controlBackgroundColor) : .clear, in: RoundedRectangle(cornerRadius: 7))
                            .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(active ? Color.accentColor : .clear))
                            .contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
                }
            }.padding(3).background(Color.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityElement(children: .contain).accessibilityLabel(label)
                .accessibilityIdentifier("diagnosis." + id)
        }
    }

    private var copyButton: some View {
        Button { draft.copy(to: .general) } label: {
            Label(draft.copied == true ? "再次复制" : "复制指令给 AI", systemImage: "doc.on.doc")
        }.accessibilityIdentifier("diagnosis.copy")
    }

    private var handoff: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 10) {
                switch draft.copied {
                case true:
                    Label("已复制指令", systemImage: "checkmark.circle.fill").foregroundColor(.weChatStatus)
                case false:
                    Label("复制失败，请手动复制下方指令", systemImage: "exclamationmark.triangle")
                        .foregroundColor(.orange)
                case nil:
                    Label("把指令发给本机 AI", systemImage: "sparkles").foregroundColor(.blue)
                }
                Spacer()
                Button(draft.preview ? "收起指令" : "查看指令") { draft.preview.toggle() }
                    .font(.callout).buttonStyle(.link).accessibilityIdentifier("diagnosis.preview")
            }.font(.headline)
            Text(draft.copied == true ? "打开能操作这台 Mac 的 AI 对话，按 ⌘V 粘贴并发送。" : "复制指令，粘贴到能操作这台 Mac 的 AI 对话里并发送。")
                .font(.callout).fixedSize(horizontal: false, vertical: true)
            if draft.preview {
                ScrollView {
                    Text(verbatim: draft.scope.prompt).font(.callout).lineSpacing(3)
                        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(10)
                }
                .id(draft.scope.engine.rawValue + "/" + draft.scope.channel.rawValue)
                .frame(height: 100)
                .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
            }
        }.padding(14).frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.blue.opacity(0.07), in: RoundedRectangle(cornerRadius: 12))
    }
}
