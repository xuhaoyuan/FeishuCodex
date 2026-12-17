import Foundation
import SwiftUI

@MainActor enum SleepTests {
    static func run() {
        let suite = "AgentLinkTests." + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        var power = PowerSnapshot(supply: .pluggedIn, systemSleepDisabled: true, lidMaySleep: true)
        var active = Set<UInt32>(), requests = [String]()
        var failCreate = false, failRelease = false
        let api = PowerAssertions(create: { name in
            requests.append(name)
            if failCreate && name == "PreventSystemSleep" { return nil }
            let id = UInt32(requests.count)
            active.insert(id)
            return id
        }, release: { id in
            if failRelease { return false }
            precondition(active.remove(id) != nil)
            return true
        })
        func controller() -> SleepControl {
            SleepControl(defaults: defaults, read: { power }, assertions: api)
        }
        let service = controller()
        service.start(running: false, observe: false)
        precondition(service.status == .off && active.isEmpty && service.power.systemSleepDisabled)
        service.setEnabled(true)
        precondition(service.status == .waiting && active.isEmpty)
        service.update(running: true)
        precondition(service.status == .active && active.count == 2)
        service.update(running: true, force: true)
        precondition(requests == ["PreventUserIdleSystemSleep", "PreventSystemSleep"])
        service.update(running: false)
        precondition(service.status == .waiting && active.isEmpty)
        power.supply = .portable
        service.update(running: true)
        precondition(service.status == .battery && active.isEmpty)
        power.supply = .unknown
        service.update(running: true, force: true)
        precondition(service.status == .unknown && active.isEmpty)
        power.supply = .pluggedIn
        service.update(running: true, force: true)
        precondition(service.status == .active && active.count == 2)
        power.hot = true
        service.update(running: true, force: true)
        precondition(service.status == .cooling && active.isEmpty)
        power.hot = false
        failCreate = true
        service.update(running: true, force: true)
        precondition(service.status == .failed && active.isEmpty)
        let prior = requests.count
        service.update(running: true, force: true)
        precondition(requests.count == prior)
        failCreate = false
        service.setEnabled(false)
        service.setEnabled(true)
        failRelease = true
        service.setEnabled(false)
        precondition(service.status == .releasing && !service.enabled)
        failRelease = false
        service.update(running: true, force: true)
        precondition(service.status == .off && active.isEmpty && service.power.systemSleepDisabled)
        service.setEnabled(true)
        service.stop()
        service.update(running: true, force: true)
        precondition(active.isEmpty)
        let restored = controller()
        restored.start(running: true, observe: false)
        precondition(restored.enabled && active.count == 2)
        restored.stop()
        precondition(active.isEmpty)
        print("PASS · Sleep controls, AC and battery, thermal pause, retries, existing power settings and cleanup")
    }
}
