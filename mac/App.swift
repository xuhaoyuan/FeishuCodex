import AppKit
import SwiftUI
import Darwin
import Sparkle

@MainActor final class Delegate:NSObject, NSApplicationDelegate, NSWindowDelegate {
    var window:NSWindow!
    var status:NSStatusItem!
    var popup=NSPopover()
    let model=Model()
    var updates:SPUStandardUpdaterController!
    var lastStatus=""
    var lockFD:Int32 = -1

    func applicationDidFinishLaunching(_ n:Notification){
        updates=SPUStandardUpdaterController(startingUpdater:true,updaterDelegate:nil,userDriverDelegate:nil)
        model.autoUpdates=updates.updater.automaticallyChecksForUpdates
        model.setAutomaticChecks={ [weak self] enabled in
            self?.updates.updater.automaticallyChecksForUpdates=enabled
            self?.model.autoUpdates=self?.updates.updater.automaticallyChecksForUpdates ?? enabled
        }
        model.checkUpdates={ [weak self] in self?.checkUpdates() }
        model.prepareFirstLaunch()
        makeMenus()
        window=NSWindow(contentRect:NSRect(x:0,y:0,width:798,height:577),styleMask:[.titled,.closable,.resizable,.miniaturizable],backing:.buffered,defer:false)
        window.title="AgentLink";window.titleVisibility = .hidden;window.titlebarAppearsTransparent=true
        window.isReleasedWhenClosed=false;window.delegate=self
        window.contentView=NSHostingView(rootView:WindowRoot(m:model))
        window.contentMinSize=NSSize(width:760,height:555)
        window.setContentSize(NSSize(width:798,height:577));window.center()
        window.setFrameAutosaveName("FeishuCodexMain") // Restore the window position from previous versions.
        status=NSStatusBar.system.statusItem(withLength:NSStatusItem.variableLength)
        status.button?.imagePosition = .imageLeading
        status.button?.target=self;status.button?.action=#selector(toggle)
        status.button?.setAccessibilityLabel("AgentLink")
        popup.behavior = .transient
        popup.animates=false
        popup.contentViewController=NSHostingController(rootView:QuickPanel(m:model,open:{[weak self] index,section in
            self?.show(index,section:section)
        },quit:{[weak self] in self?.popup.performClose(nil);NSApp.terminate(nil)}))
        model.refresh={ [weak self] in self?.updateStatus() }
        model.showFeedbackWindow={ [weak self] in self?.show(4) }
        model.showWechat={ [weak self] in self?.show(3) }
        model.showSetup={ [weak self] in self?.show(2) }
        updateStatus()
        if CommandLine.arguments.contains("--login") && (model.config != nil || model.wx.bound || !model.members.isEmpty) {
            NSApp.setActivationPolicy(.accessory)
        } else {show(model.tab)}
        model.begin()
    }
    func makeMenus(){
        let bar=NSMenu()
        func item(_ name:String)->NSMenu{
            let menu=NSMenu(title:name)
            let i=NSMenuItem(title:name,action:nil,keyEquivalent:"");i.submenu=menu;bar.addItem(i)
            return menu
        }
        let app=item("AgentLink")
        app.addItem(withTitle:"关于 AgentLink",action:#selector(NSApplication.orderFrontStandardAboutPanel(_:)),keyEquivalent:"")
        app.addItem(withTitle:"检查更新…",action:#selector(checkUpdates),keyEquivalent:"").target=self
        app.addItem(.separator())
        app.addItem(withTitle:"设置…",action:#selector(settings),keyEquivalent:",").target=self
        app.addItem(withTitle:"隐藏 AgentLink",action:#selector(NSApplication.hide(_:)),keyEquivalent:"h")
        app.addItem(.separator());app.addItem(withTitle:"退出 AgentLink",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
        let edit=item("编辑")
        for (name,sel,key) in [("撤销","undo:","z"),("剪切","cut:","x"),("拷贝","copy:","c"),("粘贴","paste:","v"),("全选","selectAll:","a")]{
            edit.addItem(withTitle:name,action:NSSelectorFromString(sel),keyEquivalent:key)
        }
        let win=item("窗口")
        win.addItem(withTitle:"打开主窗口",action:#selector(openMain),keyEquivalent:"1").target=self
        win.addItem(withTitle:"显示快捷面板",action:#selector(toggle),keyEquivalent:"2").target=self
        win.addItem(withTitle:"最小化",action:#selector(NSWindow.performMiniaturize(_:)),keyEquivalent:"m")
        win.addItem(withTitle:"关闭窗口",action:#selector(NSWindow.performClose(_:)),keyEquivalent:"w")
        NSApp.mainMenu=bar
    }
    func updateStatus(){
        let feishu = !model.shownChannels.contains(.feishu) ? nil:"飞书 "+model.activeEngine.title+" · "+model.label
        let wechat=model.shownChannels.contains(.wechat) ? "微信 "+model.wx.actual.title+" · "+model.wx.label+(model.members.isEmpty ? "" : " · "+model.memberPresence):nil
        let text=(["AgentLink"]+[feishu,wechat,model.sleepControl.enabled ? "接电防休眠 · "+model.sleepControl.status.rawValue : nil].compactMap{$0}).joined(separator:"  |  ")
        let badge=(model.health.activity=="approval" || model.weChatAccounts.contains{$0.health.activity=="approval"}) ? " !" : (model.anyBusy ? " •":(model.connected ? "":" ◦"))
        if lastStatus==text && status.button?.title==badge {return}
        lastStatus=text
        let icon=NSImage(named:"Status") ?? NSImage(systemSymbolName:"terminal",accessibilityDescription:"AgentLink")
        icon?.size=NSSize(width:18,height:18);icon?.isTemplate=true
        status.button?.image=icon
        status.button?.title=badge
        status.button?.toolTip=text
        status.button?.setAccessibilityLabel(text)
    }
    @objc func toggle(){
        if popup.isShown {popup.performClose(nil);return}
        model.tick()
        if let b=status.button{
            popup.show(relativeTo:b.bounds,of:b,preferredEdge:.minY)
            popup.contentViewController?.view.window?.makeKey()
        }
    }
    @objc func settings(){show(4)}
    @objc func checkUpdates(){
        popup.performClose(nil)
        if model.channelBusy {
            let alert=NSAlert();alert.messageText="请等当前任务结束后再检查更新。";alert.runModal();return
        }
        if !window.isVisible {show(4)}
        NSApp.activate(ignoringOtherApps:true)
        updates.checkForUpdates(nil)
    }
    @objc func openMain(){show(0)}
    func show(_ tab:Int,section:ChannelSection = .connection) {
        popup.performClose(nil)
        if !model.weChatPairing {model.navigate(tab,section:section)}
        NSApp.setActivationPolicy(.regular)
        if window.isMiniaturized {window.deminiaturize(nil)}
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
    }
    func applicationShouldHandleReopen(_ sender:NSApplication,hasVisibleWindows flag:Bool)->Bool{show(model.tab);return true}
    func windowWillClose(_ notification:Notification){if !model.terminating{NSApp.setActivationPolicy(.accessory)}}
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication)->Bool{false}
    func applicationShouldTerminate(_ sender:NSApplication)->NSApplication.TerminateReply{
        if model.anyBusy && !confirm("任务尚未完成","退出会中断当前任务并停止接收两个渠道的消息。关闭窗口可继续后台运行。","中断并退出"){return .terminateCancel}
        return .terminateNow
    }
    func applicationWillTerminate(_ n:Notification){model.shutdown()}
}
@main struct AgentLinkApp{
    @MainActor static func main(){
        umask(0o077)
        if let code = Setup.handleCLI(Array(CommandLine.arguments.dropFirst())) { exit(code) }
        let app=NSApplication.shared
        let lock:Int32
        do { lock=try AppStorage.prepare(in:AppStorage.parent) }
        catch AppStorage.Problem.busy {
            NSRunningApplication.runningApplications(withBundleIdentifier:bundle.bundleIdentifier ?? "")
                .first(where:{$0.processIdentifier != getpid()})?.activate(options:[.activateAllWindows])
            return
        } catch {
            let alert=NSAlert()
            alert.messageText="无法打开 AgentLink 数据目录"
            alert.informativeText=error as? AppStorage.Problem == .conflict
                ? "请检查「资源库 → Application Support」中的 FeishuCodex 和 AgentLink 文件夹。为避免覆盖，已暂停迁移，两个目录都已保留。"
                : "请检查「资源库 → Application Support」中的配置、文件权限与剩余空间，修复后重新打开。迁移未完成时将自动继续。"
            alert.runModal()
            return
        }
        let delegate=Delegate();delegate.lockFD=lock;app.delegate=delegate
        app.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate){app.run()}
    }
}
