// AgentLink owns only these per-process assertions. Never write a persistent
// power setting or undo another program's choice, even if it predates launch.
import Foundation
import IOKit.pwr_mgt
import IOKit.ps
import SwiftUI

struct PowerSnapshot: Equatable {
    enum Supply { case pluggedIn, portable, unknown }
    var supply: Supply
    var hot = false
    var systemSleepDisabled = false
    var lidMaySleep: Bool?

    static func current() -> Self {
        var supply: Supply = .unknown
        if let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
           let source = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue() as String? {
            switch source {
            case kIOPSACPowerValue: supply = .pluggedIn
            case kIOPSBatteryPowerValue: supply = .portable
            default: break
            }
        }
        let heat = ProcessInfo.processInfo.thermalState
        var snapshot = PowerSnapshot(supply: supply, hot: heat == .serious || heat == .critical)
        let root = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
        if root != 0 {
            defer { IOObjectRelease(root) }
            func flag(_ key: String) -> Bool? {
                IORegistryEntryCreateCFProperty(root, key as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? Bool
            }
            snapshot.systemSleepDisabled = flag("SleepDisabled") == true
            snapshot.lidMaySleep = flag(kAppleClamshellCausesSleepKey)
        }
        return snapshot
    }
}

struct PowerAssertions {
    var create: (String) -> IOPMAssertionID? = { type in
        var id = IOPMAssertionID(0)
        let result = IOPMAssertionCreateWithName(type as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn),
            "AgentLink - Keep message channels connected on AC" as CFString, &id)
        return result == kIOReturnSuccess ? id : nil
    }
    var release: (IOPMAssertionID) -> Bool = { id in
        let result = IOPMAssertionRelease(id)
        return result == kIOReturnSuccess || result == kIOReturnNotFound
    }
}

@MainActor final class SleepControl: ObservableObject {
    enum Status: String {
        case off = "已关闭"
        case waiting = "等待启用渠道"
        case battery = "等待接入电源"
        case unknown = "无法确认供电"
        case cooling = "温度过高，已暂停"
        case active = "已申请保持唤醒"
        case failed = "申请失败，稍后重试"
        case releasing = "正在重试释放"
    }

    @Published private(set) var enabled = false
    @Published private(set) var status = Status.off
    @Published private(set) var power = PowerSnapshot(supply: .unknown)
    private let defaults: UserDefaults
    private let key = "keepAwakeOnAC"
    private let read: () -> PowerSnapshot
    private let assertions: PowerAssertions
    private var held = [IOPMAssertionID]()
    private var running = false
    private var started = false
    private var retryAt = Date.distantPast
    private var nextRead = Date.distantPast
    private var changes: CFRunLoopSource?
    private var heatChanges: NSObjectProtocol?

    init(defaults: UserDefaults = .standard, read: @escaping () -> PowerSnapshot = PowerSnapshot.current,
         assertions: PowerAssertions = PowerAssertions()) {
        self.defaults = defaults
        self.read = read
        self.assertions = assertions
    }

    func start(running: Bool, observe: Bool = true) {
        guard !started else { return }
        started = true
        enabled = defaults.bool(forKey: key)
        if observe {
            heatChanges = NotificationCenter.default.addObserver(
                forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main
            ) { [weak self] _ in
                Task { @MainActor in self?.resample() }
            }
            let ctx = Unmanaged.passUnretained(self).toOpaque()
            changes = IOPSNotificationCreateRunLoopSource({ raw in
                guard let raw else { return }
                let control = Unmanaged<SleepControl>.fromOpaque(raw).takeUnretainedValue()
                Task { @MainActor in control.resample() }
            }, ctx)?.takeRetainedValue()
            if let changes { CFRunLoopAddSource(CFRunLoopGetMain(), changes, .commonModes) }
        }
        update(running: running, force: true)
    }

    func setEnabled(_ value: Bool) {
        guard started else { return }
        defaults.set(value, forKey: key)
        enabled = value
        retryAt = .distantPast
        resample()
    }

    private func resample() { update(running: running, force: true) }

    // A fresh sample on supply changes, and a fallback on the existing app
    // heartbeat for thermal changes, wake and failed assertion operations.
    func update(running: Bool, force: Bool = false) {
        guard started else { return }
        let now = Date()
        guard force || running != self.running || now >= nextRead else { return }
        self.running = running
        nextRead = now.addingTimeInterval(enabled ? 5 : 30)
        let fresh = read()
        if fresh != power { power = fresh }
        let newStatus = reconcile(now)
        if status != newStatus { status = newStatus }
    }

    private func reconcile(_ now: Date) -> Status {
        let pause: Status?
        if !enabled { pause = .off }
        else if !running { pause = .waiting }
        else if power.hot { pause = .cooling }
        else if power.supply == .unknown { pause = .unknown }
        else if power.supply != .pluggedIn { pause = .battery }
        else { pause = nil }

        if let pause {
            retryAt = .distantPast
            return releaseAll() ? pause : .releasing
        }
        if held.count == 2 && status == .active { return .active }
        guard releaseAll() else { return .releasing }
        guard now >= retryAt else { return .failed }
        // Keep the idle system up and request continued execution in Dark
        // Wake. Neither request needs the display on or overrides screen lock.
        for type in [kIOPMAssertionTypePreventUserIdleSystemSleep, kIOPMAssertionTypePreventSystemSleep] {
            guard let id = assertions.create(type) else {
                retryAt = now.addingTimeInterval(30)
                return releaseAll() ? .failed : .releasing
            }
            held.append(id)
        }
        return .active
    }

    private func releaseAll() -> Bool {
        held = held.filter { !assertions.release($0) }
        return held.isEmpty
    }

    func stop() {
        started = false
        if let heatChanges { NotificationCenter.default.removeObserver(heatChanges) }
        if let changes { CFRunLoopSourceInvalidate(changes) }
        heatChanges = nil
        changes = nil
        status = releaseAll() ? .off : .releasing
    }

    deinit {
        if let heatChanges { NotificationCenter.default.removeObserver(heatChanges) }
        if let changes { CFRunLoopSourceInvalidate(changes) }
        for id in held { _ = assertions.release(id) }
    }
}

struct SleepPreference: View {
    @ObservedObject var control: SleepControl
    var compact = false
    private var tint: Color {
        switch control.status {
        case .active: return teal
        case .failed, .releasing, .cooling, .unknown: return .orange
        default: return .secondary
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: compact ? 8 : 12) {
                Mark(icon: "powerplug.fill", tint: control.enabled ? tint : .indigo, size: compact ? 27 : 34)
                VStack(alignment: .leading, spacing: 3) {
                    Text("接电防休眠").font(compact ? .body.weight(.medium) : .headline)
                    if !compact {
                        Text("接电并启用渠道时保持唤醒，屏幕可锁定或熄灭。拔电、暂停全部渠道或退出后停止。")
                            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
                Text(control.status.rawValue).font(.callout).foregroundColor(tint).fixedSize()
                Toggle("接电防休眠", isOn: Binding(get: { control.enabled }, set: { control.setEnabled($0) }))
                    .labelsHidden().toggleStyle(.switch).controlSize(.small)
                    .accessibilityIdentifier("power.keepAwake")
                    .help("仅在接电并启用渠道时请求保持唤醒。合盖后仍可能休眠，详见全局设置。")
            }
            if !compact {
                if control.power.systemSleepDisabled {
                    Label("系统已另行禁用睡眠。关闭此开关只会释放 AgentLink 的请求。", systemImage: "info.circle")
                        .font(.callout).foregroundStyle(.secondary)
                }
                if control.power.lidMaySleep != nil {
                    Label("合盖后仍可能休眠。建议接通电源，连接外接显示器、键盘和鼠标，保持散热。", systemImage: "laptopcomputer")
                        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}
