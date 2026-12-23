import AppKit
import SwiftUI

// Synthetic profiles only. Never request a QR code, read the keychain, start a
// worker, or mutate the installed app's settings during these checks.
@MainActor enum MemberTests {
    static func run() throws {
        let first=UUID(),second=UUID()
        let temp=URL(fileURLWithPath:"/private/tmp/AgentLink-test-"+UUID().uuidString)
        try secureDir(temp)
        defer {try? fm.removeItem(at:temp)}
        let work=Project(name:"Demo",cwd:temp.appendingPathComponent("Demo").path)
        let another=Project(name:"Next",cwd:temp.appendingPathComponent("Next").path)
        try secureDir(URL(fileURLWithPath:work.cwd))
        try secureDir(URL(fileURLWithPath:another.cwd))
        let link=temp.appendingPathComponent("alias")
        try fm.createSymbolicLink(atPath:link.path,withDestinationPath:work.cwd)
        precondition(WeChatMembers.safeDirectory(temp) && !WeChatMembers.safeDirectory(link))
        precondition(!WeChatMembers.shareable(Project(name:"alias",cwd:link.path)))
        precondition(!WeChatMembers.shareable(Project(name:"unavailable",cwd:work.cwd+"/absent")))
        let owner=WeChatProfile(key:UUID(),ownerLabel:"0123",engine:.codex,node:"/test/node",bin:"/test/codex",
                                enabled:true,expired:false,projects:[work])
        let label=String(repeating:"家",count:32)
        func profile(_ id:UUID,_ access:MemberAccess)->WeChatProfile {
            WeChatProfile(key:UUID(),ownerLabel:"0123",engine:.codex,node:owner.node,bin:owner.bin,
                          enabled:true,expired:false,projects:WeChatMembers.projects(id:id,access:access,available:[work]),
                          memberID:id,memberName:label,memberAccess:access)
        }
        func login(_ who:String,_ bot:String)->WeChatCredential {
            WeChatCredential(owner:who+"0123@im.wechat",botId:bot+"@im.bot",token:"fake-private-credential",
                             baseURL:"https://ilinkai.weixin.qq.com",boundAt:1234)
        }
        let personal=login("owner","primary"),family=login("family","second")
        let member=profile(first,.private),shared=profile(second,.shared)
        let root=WeChatMembers.workspace(first)
        let usage="agy acp --sandbox --disable-telemetry --gemini-dir --include-default-customizations"
        precondition(Doctor.memberProtectionIssue(usage,sandboxAvailable:true)==nil)
        precondition(Doctor.memberProtectionIssue(usage,sandboxAvailable:false) != nil)
        for flag in ["--gemini-dir","--include-default-customizations"] {
            let unsupported=usage.replacingOccurrences(of:flag,with:flag+"-preview")
            precondition(Doctor.memberProtectionIssue(unsupported,sandboxAvailable:true) != nil)
        }
        precondition(WeChatMembers.validName(label) && !WeChatMembers.validName(label+"人"))
        precondition(!WeChatMembers.validName("  ") && !WeChatMembers.validName("a\nb"))
        let longest=String(repeating:"家",count:48)
        precondition(WeChatMembers.validWorkspaceName(longest))
        for invalid in ["","  "," 书房","书房 ","a\tb","a\nb","a\u{2028}b","0123","１２３",longest+"人"] {
            precondition(!WeChatMembers.validWorkspaceName(invalid))
        }
        precondition(WeChatMembers.defaultWorkspaceName(" 小雨 ")=="小雨的工作区")
        precondition(WeChatMembers.legacyWorkspaceName("小雨",taken:["小雨的工作区"])=="小雨的工作区 (2)")
        precondition(WeChatMembers.sameWorkspaceName("Demo","Ｄｅｍｏ"))
        precondition(root.cwd==WeChatProfile.root.appendingPathComponent("members/"+first.uuidString+"/workspace").path)
        precondition(member.projects==[root] && member.directory != owner.directory)
        precondition(owner.workerEnvironment["AGENTLINK_MEMBER_ID"]==nil)
        precondition(member.workerEnvironment["AGENTLINK_MEMBER_ID"]==first.uuidString)
        precondition(member.workerEnvironment["AGENTLINK_WECHAT_HOME"]==member.directory.path)
        precondition(member.workerEnvironment["AGENTLINK_LOCK_DIR"]==owner.workerEnvironment["AGENTLINK_LOCK_DIR"])
        precondition(!member.workerEnvironment.values.contains(family.token))
        precondition(!member.directory.path.hasPrefix(root.cwd) && !WeChatMembers.location(first).path.hasPrefix(root.cwd))
        precondition(WeChatMembers.workspace(second) != root && shared.projects==[WeChatMembers.workspace(second),work])
        for unsafe in [store.path,store.deletingLastPathComponent().path,WeChatProfile.root.path,root.cwd,member.directory.path] {
            precondition(!WeChatMembers.shareable(Project(name:"Application state",cwd:unsafe)))
        }
        precondition(MemberAccess.requested(sharing:false,ownerAccess:true) == .owner)
        precondition(MemberAccess.requested(sharing:true,ownerAccess:false) == .shared)
        precondition(MemberAccess.requested(sharing:false,ownerAccess:false) == .private)
        let legacy=try JSONEncoder().encode(owner)
        precondition(!String(decoding:legacy,as:UTF8.self).contains("member"))
        var original=try JSONDecoder().decode(WeChatProfile.self,from:legacy)
        original.prepareAssistant()
        precondition(original.usesAssistant && !original.permits(.follow) && !original.permits(.autoReply))
        let oldInput=try JSONSerialization.jsonObject(with:owner.bootData(personal)) as! [String:Any]
        precondition(oldInput["assistantMode"] as? Bool == true && oldInput["assistantFollow"] as? Bool == false)
        var fresh=original;fresh.welcome=true
        let greeting=try JSONSerialization.jsonObject(with:fresh.bootData(personal)) as! [String:Any]
        precondition(greeting["welcome"] as? Bool == true && greeting["engineNoticeID"]==nil)
        var primarySwitch=original
        primarySwitch.applyEngine(.codex,bin:owner.bin,node:owner.node,recordSwitch:true)
        precondition(primarySwitch.engineNoticeID==nil)
        primarySwitch.applyEngine(.antigravity,bin:"/test/agy",node:owner.node,recordSwitch:false)
        precondition(primarySwitch.engineNoticeID==nil)
        primarySwitch.applyEngine(.codex,bin:owner.bin,node:owner.node,recordSwitch:true)
        precondition(primarySwitch.engineNoticeID != nil)
        let primaryWire=try JSONSerialization.jsonObject(with:primarySwitch.bootData(personal)) as! [String:Any]
        precondition(primaryWire["engineNoticeID"] as? String==primarySwitch.engineNoticeID?.uuidString)
        let originalBody=try JSONSerialization.jsonObject(with:original.bootData(personal)) as! [String:Any]
        precondition(originalBody["welcome"]==nil)
        precondition(originalBody["assistantProfileKey"] as? String == owner.key.uuidString)
        precondition(originalBody["personalPrimaryKey"]==nil && originalBody["assistantName"]==nil)
        precondition(originalBody["assistantMode"] as? Bool == true && originalBody["assistantModeAt"] as? Int64 == original.assistantModeAt)
        precondition(originalBody["assistantFollow"] as? Bool == false && originalBody["assistantAutoReply"] as? Bool == false)
        var assistant=owner
        assistant.assistantMode=true;assistant.assistantModeAt=1235
        assistant.prepareAssistant()
        precondition(assistant.permits(.autoReply) && assistant.assistantFollowAt==1235)
        precondition(assistant.setAssistantOption(.follow,false) && !assistant.permits(.autoReply))
        precondition(!assistant.setAssistantOption(.autoReply,true))
        let before=time()
        precondition(assistant.setAssistantOption(.follow,true) && assistant.assistantFollowAt!>=before)
        precondition(!assistant.permits(.autoReply) && assistant.setAssistantOption(.autoReply,true))
        let grant=assistant.assistantModeAt!
        let since=assistant.assistantFollowAt!
        assistant.applyEngine(.codex,bin:owner.bin,node:owner.node,recordSwitch:true)
        assistant=try JSONDecoder().decode(WeChatProfile.self,from:JSONEncoder().encode(assistant))
        precondition(assistant.permits(.autoReply) && assistant.assistantModeAt==grant && assistant.assistantFollowAt==since)
        let assistantWire=try JSONSerialization.jsonObject(with:assistant.bootData(personal)) as! [String:Any]
        precondition(assistantWire["assistantMode"] as? Bool == true && assistantWire["assistantModeAt"] as? Int64 == grant)
        precondition(assistantWire["assistantFollow"] as? Bool == true && assistantWire["assistantFollowAt"] as? Int64 == since)
        precondition(assistantWire["assistantAutoReply"] as? Bool == true)
        precondition(assistant.key==owner.key && assistant.projects==owner.projects && assistant.engineNoticeID==nil)
        assistant.applyEngine(.antigravity,bin:"/test/agy",node:owner.node,recordSwitch:true)
        precondition(assistant.usesAssistant && !assistant.permits(.follow) && !assistant.permits(.autoReply))
        let agyGrant=assistant.assistantModeAt!
        precondition(agyGrant>grant)
        let agyAssistantWire=try JSONSerialization.jsonObject(with:assistant.bootData(personal)) as! [String:Any]
        precondition(agyAssistantWire["assistantProfileKey"]==nil && agyAssistantWire["personalCodex"]==nil)
        precondition(agyAssistantWire["engine"] as? String == "antigravity" && agyAssistantWire["assistantMode"] as? Bool == true && agyAssistantWire["assistantModeAt"] as? Int64 == agyGrant)
        precondition(agyAssistantWire["assistantFollow"] as? Bool == false && agyAssistantWire["assistantAutoReply"] as? Bool == false)
        assistant.applyEngine(.codex,bin:owner.bin,node:owner.node,recordSwitch:true)
        precondition(assistant.usesAssistant && assistant.assistantModeAt!>agyGrant)
        precondition(!assistant.permits(.follow) && !assistant.permits(.autoReply))
        precondition(originalBody["memberID"]==nil && originalBody["memberAccess"]==nil && originalBody["memberEngineAt"]==nil)
        var both=owner
        both.alternateBin="/test/agy"
        let saved=try JSONDecoder().decode(WeChatProfile.self,from:JSONEncoder().encode(both))
        let paths=saved.preferences(Paths())
        precondition(paths.agy=="/test/agy" && paths.codex==owner.bin)
        let wire=try JSONSerialization.jsonObject(with:saved.bootData(personal)) as! [String:Any]
        precondition(wire["alternateBin"]==nil && wire["bin"] as? String==owner.bin)
        both.memberEngineAt=1234
        precondition((try? both.bootData(personal))==nil)
        for level:MemberAccess in [.private,.shared,.owner] {
            let p=profile(first,level)
            let bytes=try JSONEncoder().encode(p)
            for secret in [family.owner,family.botId,family.token,family.baseURL] {
                precondition(!String(decoding:bytes,as:UTF8.self).contains(secret))
            }
            let loaded=try JSONDecoder().decode(WeChatProfile.self,from:bytes)
            let payload=try JSONSerialization.jsonObject(with:loaded.bootData(family)) as! [String:Any]
            precondition(payload["memberID"] as? String == first.uuidString && payload["memberAccess"] as? String == level.rawValue)
            precondition(payload["memberName"]==nil && payload["engine"] as? String == "codex")
            precondition(payload["memberAccessAt"] as? Int64 == family.boundAt)
            precondition(payload["memberEngineAt"]==nil)
            precondition(payload["assistantMode"]==nil && payload["assistantModeAt"]==nil)
            precondition(payload["personalCodex"]==nil && payload["personalPrimaryKey"]==nil)
            precondition(payload["assistantProfileKey"]==nil && payload["assistantName"]==nil)
            try personalAccount(loaded, login: family, primary: owner, work: work)
            for engine:Engine in [.codex,.antigravity] {
                var forged=loaded
                if engine == .antigravity { forged.applyEngine(.antigravity,bin:"/test/agy",node:owner.node,recordSwitch:false) }
                forged.prepareAssistant()
                precondition(!forged.setAssistantOption(.follow,true) && !forged.setAssistantOption(.autoReply,true))
                forged.assistantFollow=true
                forged.assistantAutoReply=true
                precondition((try? forged.bootData(family))==nil)
                forged.assistantMode=true
                forged.assistantModeAt=time()
                precondition(!forged.usesAssistant && (try? forged.bootData(family))==nil)
            }
            try engineSelection(loaded,login:family,work:work,unshared:another)
            var changed=loaded
            changed.renewAccess()
            let next=try JSONSerialization.jsonObject(with:changed.bootData(family)) as! [String:Any]
            precondition((next["memberAccessAt"] as? Int64 ?? 0) > family.boundAt && next["boundAt"] as? Int64 == family.boundAt)
            let dirs=payload["projects"] as! [[String:String]]
            precondition(dirs.first?["cwd"]==root.cwd && dirs.count==(level == .private ? 1:2))
            let updated=WeChatMembers.projects(id:first,access:level,available:[another])
            precondition(updated == (level == .private ? [root]:[root,another]))
            let restored=WeChatModel(memberID:first,memberName:label,restored:loaded)
            precondition(!restored.canChangeAssistant)
            precondition(restored.sharing==(level != .private) && restored.ownerAccess==(level == .owner))
            precondition(restored.sharedProjects==(level == .private ? []:[work]))
            precondition(restored.memberWorkspace?.name==label+"的工作区")
            precondition(restored.profile?.memberAccessAt==nil && restored.memberWorkspace?.cwd==root.cwd)
            var renamed=restored.profile!
            renamed.memberAccessAt=5678
            precondition(renamed.setWorkspaceName("飞书工作区"))
            let available=[Project(name:"飞书工作区",cwd:work.cwd)]
            let named=WeChatMembers.projects(id:first,access:level,available:available,name:"飞书工作区")
            renamed.setProjects(named,access:level)
            precondition(renamed.memberAccessAt==5678 && renamed.key==loaded.key)
            precondition(renamed.projects.map(\.cwd)==loaded.projects.map(\.cwd))
            let roundTrip=try JSONDecoder().decode(WeChatProfile.self,from:JSONEncoder().encode(renamed))
            let relaunch=WeChatModel(memberID:first,memberName:label,restored:roundTrip)
            precondition(relaunch.memberWorkspace?.name=="飞书工作区" && relaunch.memberWorkspace?.cwd==root.cwd)
            let renamedBody=try JSONSerialization.jsonObject(with:roundTrip.bootData(family)) as! [String:Any]
            let titles=(renamedBody["projects"] as! [[String:String]]).compactMap{$0["name"]}
            precondition(titles==(level == .private ? ["飞书工作区"]:["飞书工作区","默认工作区"]))
            precondition(renamedBody["memberAccessAt"] as? Int64 == 5678)
            renamed.setProjects([named[0],another],access:.shared)
            precondition((renamed.memberAccessAt ?? 0)>5678)
        }
        var malformed=member
        malformed.projects.append(work)
        precondition((try? malformed.bootData(family))==nil)
        malformed.projects=[WeChatMembers.workspace(second)]
        precondition((try? malformed.bootData(family))==nil)
        malformed=shared;malformed.engine = .antigravity;malformed.memberAccess = .private
        precondition((try? malformed.bootData(family))==nil)
        malformed=member;malformed.memberAccess=nil
        precondition((try? malformed.bootData(family))==nil)
        malformed=member;malformed.memberID=nil
        precondition((try? malformed.bootData(family))==nil)
        let profiles=[owner,member]
        func read(_ p:WeChatProfile)->WeChatCredential {p.memberID==nil ? personal:family}
        precondition(personal.ownerSuffix==family.ownerSuffix)
        try WeChatMembers.checkIdentity(login("third","third"),target:second,profiles:profiles,read:read)
        try WeChatMembers.checkIdentity(login("family","renewed"),target:first,profiles:profiles,read:read)
        try WeChatMembers.checkIdentity(login("owner","renewed"),target:nil,profiles:profiles,read:read)
        for (candidate,target) in [(personal,Optional(second)),(login("other","primary"),second),
                                   (family,nil),(login("third","third"),nil),(login("different","renewed"),first)] {
            precondition((try? WeChatMembers.checkIdentity(candidate,target:target,profiles:profiles,read:read))==nil)
        }
        precondition((try? WeChatMembers.checkIdentity(family,target:first,profiles:profiles) { _ in
            throw CocoaError(.fileReadNoPermission)
        })==nil)
        _ = NSApplication.shared
        let model=Model()
        let active=WeChatModel(memberID:first,memberName:label,restored:member)
        let other=WeChatModel(memberID:second,memberName:label,restored:shared)
        let draft=WeChatModel(memberID:UUID(),memberName:"小雨",workspaceName:"小雨的相册")
        let originalWorkspace=draft.memberWorkspace!
        model.projects=[work,another]
        model.members=[active,draft]
        precondition(!model.renameMemberWorkspace(model.wx,name:"不能改主账号"))
        for invalid in ["  ","0123"," demo ","ＤＥＭＯ","Next",active.memberWorkspace!.name] {
            precondition(!model.renameMemberWorkspace(draft,name:invalid) && !draft.issue.isEmpty)
            precondition(draft.memberWorkspace==originalWorkspace)
        }
        draft.showingQR=true
        precondition(!model.renameMemberWorkspace(draft,name:"扫码期间不改名"))
        draft.showingQR=false
        precondition(model.renameMemberWorkspace(draft,name:"  家庭相册  "))
        precondition(draft.memberWorkspace==Project(name:"家庭相册",cwd:originalWorkspace.cwd))
        precondition(draft.issue.isEmpty && model.projects==[work,another])
        model.members=[active,other]
        precondition(!model.canSwitchMemberEngine(model.wx) && !model.canSwitchMemberEngine(draft))
        precondition(model.canSwitchMemberEngine(active) && !model.switchMemberEngine(active,to:.codex))
        for account in [active,other,draft] {
            for option in AssistantOption.allCases {
                precondition(!model.canChooseAssistant(option, for:.wechat, member:account))
            }
        }
        var secondOwner=profile(second,.owner)
        precondition(secondOwner.setPersonalCodex(true,primaryKey:owner.key))
        precondition(secondOwner.setAssistantOption(.follow,true))
        let secondPhone=WeChatModel(memberID:second,memberName:label,restored:secondOwner)
        model.members=[active,secondPhone]
        precondition(model.canChooseAssistant(.follow, for:.wechat, member:secondPhone))
        precondition(!model.canChooseAssistant(.autoReply, for:.wechat, member:secondPhone))
        precondition(!model.canChooseAssistant(.follow, for:.feishu, member:secondPhone))
        let controls=NSHostingController(rootView:AssistantControls(m:model,channel:.wechat,member:secondPhone))
        let measured=controls.sizeThatFits(in:CGSize(width:520,height:240))
        precondition(measured.width<=521 && measured.height>0 && measured.height<100)
        model.members=[active,other]
        active.checking=true
        precondition(!model.switchMemberEngine(active,to:.antigravity) && model.canSwitchMemberEngine(other))
        active.checking=false
        precondition(model.shownChannels.contains(.wechat) && model.weChatEnabled)
        model.navigate(3)
        active.showingQR=true
        model.navigate(4)
        precondition(model.tab==3 && model.weChatPairing && model.channelBusy)
        precondition(!model.canSwitchMemberEngine(active) && !model.canSwitchMemberEngine(other))
        active.showingQR=false
        try projectSelection(model,privateMember:active,sharedMember:other,work:work,unshared:another)
        memberDialog(model,member:active)
        accountPages(model)
        dashboard(model)
        let panel=NSHostingController(rootView:WeChatMembersPanel(m:model))
        let size=panel.sizeThatFits(in:CGSize(width:700,height:900))
        precondition(size.width<=701 && size.height<=901 && size.height>0,"Member list overflow: \(size)")
        let quick=NSHostingController(rootView:QuickChannel(m:model,channel:.wechat,open:{_,_ in}))
        let row=quick.sizeThatFits(in:CGSize(width:292,height:300))
        precondition(row.width<=293 && row.height<150,"Member quick row overflow: \(row)")
        print("PASS · WeChat member isolation, scopes, names, identity checks, legacy settings, lifecycle and layout")
    }

    private static func personalAccount(_ source: WeChatProfile, login: WeChatCredential,
                                        primary: WeChatProfile, work: Project) throws {
        var p=source
        precondition(!p.setPersonalCodex(true,primaryKey:nil))
        precondition(!p.setPersonalCodex(true,primaryKey:source.key))
        guard source.memberAccess == .owner else {
            precondition(!p.setPersonalCodex(true,primaryKey:primary.key))
            p.personalCodex=true;p.personalPrimaryKey=primary.key
            p.assistantMode=true;p.assistantModeAt=time()
            precondition(!p.usesAssistant && (try? p.bootData(login))==nil)
            return
        }
        p.memberName="主微信"
        precondition(!p.setPersonalCodex(true,primaryKey:primary.key))
        p.memberName=source.memberName
        p.memberAccessAt=login.boundAt
        precondition(p.setPersonalCodex(true,primaryKey:primary.key) && p.usesAssistant)
        precondition(!p.setPersonalCodex(true,primaryKey:primary.key))
        let stamp=p.assistantModeAt!
        precondition(stamp>login.boundAt && p.memberAccessAt==login.boundAt)
        let saved=try JSONDecoder().decode(WeChatProfile.self,from:JSONEncoder().encode(p))
        let restored=WeChatModel(memberID:saved.memberID,memberName:saved.memberName!,restored:saved)
        precondition(restored.profile?.usesAssistant==true && restored.canChangePersonalCodex)
        precondition(restored.profile?.assistantModeAt==stamp && restored.canChangeAssistant)
        precondition(!p.permits(.follow) && !p.permits(.autoReply))
        var main=primary
        main.assistantMode=true;main.assistantModeAt=login.boundAt
        main.prepareAssistant()
        precondition(p.matchesPrimary(main))
        main.assistantModeAt=stamp+1
        precondition(!p.matchesPrimary(main))
        main.assistantModeAt=login.boundAt
        main.key=UUID()
        precondition(!p.matchesPrimary(main))
        var legacy=p
        legacy.assistantAutoReply=nil;legacy.assistantFollow=nil
        legacy.prepareAssistant()
        precondition(legacy.permits(.autoReply) && legacy.assistantFollowAt==stamp)
        legacy.assistantFollowAt=nil
        legacy.prepareAssistant()
        precondition(!legacy.permits(.follow) && !legacy.permits(.autoReply))
        precondition(p.setAssistantOption(.follow,true) && p.setAssistantOption(.autoReply,true))
        precondition(p.assistantModeAt==stamp && p.permits(.autoReply))
        let wire=try JSONSerialization.jsonObject(with:saved.bootData(login)) as! [String:Any]
        precondition(wire["personalCodex"] as? Bool==true && wire["assistantMode"] as? Bool==true)
        precondition(wire["assistantProfileKey"] as? String==source.key.uuidString)
        precondition(wire["personalPrimaryKey"] as? String==primary.key.uuidString)
        precondition(wire["assistantName"] as? String==source.memberName && wire["memberName"]==nil)
        precondition(wire["assistantModeAt"] as? Int64==stamp)
        precondition(wire["assistantFollow"] as? Bool == false && wire["assistantAutoReply"] as? Bool == false)
        let activeWire=try JSONSerialization.jsonObject(with:p.bootData(login)) as! [String:Any]
        precondition(activeWire["assistantFollow"] as? Bool == true && activeWire["assistantAutoReply"] as? Bool == true)
        precondition(activeWire["assistantFollowAt"] as? Int64 == p.assistantFollowAt)
        var invalid=saved;invalid.personalPrimaryKey=nil
        precondition(!invalid.usesAssistant && (try? invalid.bootData(login))==nil)
        invalid=saved;invalid.assistantModeAt=login.boundAt-1
        precondition((try? invalid.bootData(login))==nil)
        invalid=saved;invalid.engine = .antigravity
        precondition(!invalid.usesAssistant && (try? invalid.bootData(login))==nil)
        var report=Report()
        report.engine = .antigravity;report.node=saved.node;report.nodeReady=true
        report.agy="/test/agy";report.agyReady=true
        let switched=saved.switchingMember(to:.antigravity,verified:report,available:[work])!
        var downgraded=saved
        downgraded.setProjects(saved.projects,access:.shared)
        p.setProjects(Array(p.projects.prefix(1)),access:.owner)
        precondition(p.usesAssistant && p.assistantModeAt==stamp)
        let priorAccess=p.memberAccessAt
        precondition(p.setPersonalCodex(false,primaryKey:nil))
        precondition((p.memberEngineAt ?? 0)>stamp && p.memberAccessAt==priorAccess)
        for item in [p,downgraded,switched] {
            precondition(!item.usesAssistant && item.personalCodex==nil && item.personalPrimaryKey==nil)
            let payload=try JSONSerialization.jsonObject(with:item.bootData(login)) as! [String:Any]
            precondition(payload["assistantMode"]==nil && payload["assistantModeAt"]==nil)
            precondition(payload["assistantName"]==nil && payload["assistantProfileKey"]==nil)
            precondition(payload["assistantFollow"]==nil && payload["assistantAutoReply"]==nil && payload["assistantFollowAt"]==nil)
        }
        downgraded.setProjects(source.projects,access:.owner)
        precondition(!downgraded.usesAssistant)
    }

    private static func engineSelection(_ profile:WeChatProfile,login:WeChatCredential,work:Project,unshared:Project)throws {
        var p=profile
        p.memberAccessAt=login.boundAt+10
        p.enabled=false
        var r=Report()
        r.engine = .antigravity;r.node=p.node;r.nodeReady=true;r.agy="/test/agy"
        precondition(p.switchingMember(to:.antigravity,verified:r,available:[work,unshared])==nil)
        r.agyReady=true;r.issues=["沙箱不可用"]
        precondition(p.switchingMember(to:.antigravity,verified:r,available:[work,unshared])==nil)
        r.issues=[]
        let next=p.switchingMember(to:.antigravity,verified:r,available:[work,unshared])!
        precondition(next.engine == .antigravity && next.bin==r.agy && !next.enabled)
        precondition(next.engineNoticeID != nil)
        precondition(next.memberEngineAt != nil && next.memberAccessAt==p.memberAccessAt)
        precondition(next.memberID==p.memberID && next.key==p.key && next.directory==p.directory)
        precondition(next.memberAccess==p.memberAccess && next.projects==p.projects && next.ownerLabel==p.ownerLabel)
        let wire=try JSONSerialization.jsonObject(with:next.bootData(login)) as! [String:Any]
        precondition(wire["engine"] as? String=="antigravity" && wire["bin"] as? String==r.agy)
        precondition(wire["engineNoticeID"] as? String==next.engineNoticeID?.uuidString)
        precondition(wire["boundAt"] as? Int64==login.boundAt && wire["memberAccessAt"] as? Int64==p.memberAccessAt)
        precondition(wire["memberEngineAt"] as? Int64==next.memberEngineAt && wire["memberAccess"] as? String==p.memberAccess?.rawValue)
        let saved=try JSONDecoder().decode(WeChatProfile.self,from:JSONEncoder().encode(next))
        let account=WeChatModel(memberID:saved.memberID,memberName:saved.memberName!,restored:saved)
        precondition(account.bound && !account.enabled && account.engine == .antigravity && account.actual == .antigravity)
        precondition(account.paths.agy==r.agy && account.memberWorkspace?.cwd==p.projects[0].cwd)
        precondition(account.sharing==(p.memberAccess != .private) && account.ownerAccess==(p.memberAccess == .owner))
        precondition(saved.switchingMember(to:.codex,verified:r,available:[work,unshared])==nil)
        r.engine = .codex;r.codex=p.bin;r.codexReady=true;r.agyReady=false
        let back=saved.switchingMember(to:.codex,verified:r,available:[work,unshared])!
        precondition(back.engine == .codex && back.bin==p.bin && back.key==p.key && back.projects==p.projects)
        precondition(back.engineNoticeID != nil && back.engineNoticeID != saved.engineNoticeID)
        precondition(back.memberAccessAt==p.memberAccessAt && back.memberEngineAt!>saved.memberEngineAt!)
        if saved.memberAccess != .private {
            let removed=saved.switchingMember(to:.codex,verified:r,available:[unshared])!
            precondition(removed.projects==Array(p.projects.prefix(1)) && removed.memberAccessAt!>p.memberAccessAt!)
            var restricted=saved
            restricted.setProjects(Array(saved.projects.prefix(1)),access:.private)
            precondition(restricted.memberAccessAt!>saved.memberAccessAt! && restricted.memberEngineAt==saved.memberEngineAt)
            let limited=restricted.switchingMember(to:.codex,verified:r,available:[work,unshared])!
            precondition(limited.memberAccess == .private && limited.projects.count==1)
            precondition(limited.memberAccessAt==restricted.memberAccessAt && limited.key==p.key)
        }
    }

    private static func memberDialog(_ model:Model,member:WeChatModel) {
        model.navigate(3)
        let before=model.members.map(\.memberID)
        let setup=MemberSetup(inspect:{ selected,_ in available(selected) })
        model.memberSetup=setup
        precondition(model.weChatPairing && model.channelBusy && model.weChatLocked)
        model.navigate(4)
        precondition(model.tab==3)
        func checkSize(){
            let view=NSHostingController(rootView:AddMemberSheet(m:model,setup:setup))
            let size=view.sizeThatFits(in:CGSize(width:448,height:640))
            precondition(size.width<=449 && size.height>0 && size.height<555,"Member sheet overflow: \(size)")
        }
        checkSize()
        setup.name="小雨"
        precondition(setup.engine == nil && setup.prepare(in:model)==nil && !setup.issue.isEmpty)
        setup.select(.codex,in:model)
        wait { setup.ready }
        for (name,title) in [("  ",""),("主微信","测试"),(member.memberName,"测试"),("小雨","１２３"),
                             ("小雨",model.projects[0].name),("小雨",member.memberWorkspace!.name)] {
            setup.name=name;setup.workspaceName=title
            precondition(setup.prepare(in:model)==nil && !setup.issue.isEmpty)
        }
        checkSize()
        setup.name="  小雨  ";setup.workspaceName=" "
        precondition(setup.engine == .codex)
        setup.select(.antigravity,in:model)
        precondition(!setup.ready && setup.prepare(in:model)==nil)
        checkSize()
        wait { setup.ready }
        checkSize()
        let first=setup.prepare(in:model)!
        precondition(first.engine == .antigravity && first.actual == .antigravity)
        precondition(first.memberName=="小雨" && first.memberWorkspace?.name=="小雨的工作区")
        precondition(!first.bound && !first.sharing && !first.ownerAccess && !model.weChatAccounts.contains{$0===first})
        first.checking=true
        checkSize()
        var revoked=available(.antigravity)
        revoked.agyReady=false
        revoked.issues=["当前版本不支持隔离成员设置"]
        first.report=revoked
        setup.back()
        checkSize()
        precondition(!setup.ready && setup.prepare(in:model)==nil)
        precondition(setup.draft==nil && setup.cleanName=="小雨" && model.memberSetup===setup)
        precondition(setup.engine == .antigravity)
        setup.select(.codex,in:model)
        wait { setup.ready }
        setup.workspaceName=" 家庭相册 "
        let second=setup.prepare(in:model)!
        precondition(second.engine == .codex)
        precondition(second.memberWorkspace?.name=="家庭相册" && second.memberID != first.memberID)
        second.issue="请先登录 Codex 后重试。"
        checkSize()
        second.binding=true
        setup.back();setup.cancel(in:model)
        precondition(model.isBindingWeChat && model.memberSetup===setup && setup.draft===second)
        second.binding=false
        setup.cancel(in:model)
        precondition(model.memberSetup==nil && !model.weChatPairing && setup.draft==nil)
        precondition(model.members.map(\.memberID)==before && setup.prepare(in:model)==nil)
        preflight(model)
        print("PASS · WeChat member form, validation, back, retry layout, binding lock and cancellation")
    }

    private nonisolated static func available(_ selected:Engine)->Report {
        var report=Report()
        report.engine=selected
        report.node="/fake/node"
        report.nodeReady=true
        if selected == .codex {report.codex="/fake/codex";report.codexReady=true}
        else {report.agy="/fake/agy";report.agyReady=true}
        return report
    }

    private static func wait(_ condition:()->Bool) {
        let deadline=Date().addingTimeInterval(4)
        while !condition() {
            precondition(Date()<deadline,"Timed out waiting for member preflight")
            RunLoop.current.run(until:Date().addingTimeInterval(0.015))
        }
    }

    private static func preflight(_ model:Model) {
        typealias Status=MemberSetup.Availability
        for selected in Engine.allCases {
            let good=available(selected)
            precondition(Status.result(good,for:selected) == .ready)
            var missing=good
            missing.nodeReady=false
            precondition(Status.result(missing,for:selected) != .ready)
            missing=good;missing.codex="";missing.agy=""
            precondition(Status.result(missing,for:selected) != .ready)
            var loggedOut=good
            loggedOut.agyReady=false;loggedOut.codexReady=false
            precondition(Status.result(loggedOut,for:selected) != .ready)
            var unsupported=good
            unsupported.issues=["无法开启成员工作区保护"]
            precondition(Status.result(unsupported,for:selected) != .ready)
        }
        // Only the first Codex check waits. Its success must never replace a
        // newer failure, even after switching away and back to the same engine.
        let once=DispatchSemaphore(value:1),started=DispatchSemaphore(value:0)
        let finish=DispatchSemaphore(value:0),done=DispatchSemaphore(value:0)
        let setup=MemberSetup(inspect:{ engine,_ in
            precondition(!Thread.isMainThread)
            if engine == .codex {
                guard once.wait(timeout:.now()) == .success else {return Report()}
                defer { once.signal() }
                started.signal()
                precondition(finish.wait(timeout:.now()+10) == .success)
                done.signal()
            }
            return available(engine)
        })
        model.memberSetup=setup
        setup.name="小雨";setup.workspaceName="相册"
        setup.select(.codex,in:model)
        wait { started.wait(timeout:.now()) == .success }
        precondition(setup.availability == .checking && setup.prepare(in:model)==nil)
        setup.select(.antigravity,in:model)
        wait { setup.ready }
        precondition(setup.draft==nil && setup.engine == .antigravity)
        setup.select(.codex,in:model)
        wait { setup.availability != .checking }
        guard case .unavailable=setup.availability else {preconditionFailure("Missing CLI should block pairing")}
        finish.signal()
        wait { done.wait(timeout:.now()) == .success }
        RunLoop.current.run(until:Date().addingTimeInterval(0.06))
        setup.check(in:model)
        precondition(!setup.ready && setup.draft==nil && setup.cleanName=="小雨" && setup.workspaceName=="相册")
        setup.select(.antigravity,in:model)
        setup.cancel(in:model)
        RunLoop.current.run(until:Date().addingTimeInterval(0.2))
        precondition(model.memberSetup==nil && setup.availability == .unselected && setup.draft==nil)
        print("PASS · Member engine preflight, unavailable CLI, late replies, retry and cancellation")
    }

    private static func dashboard(_ model:Model) {
        model.navigate(0)
        let count=model.members.count+(model.wx.bound ? 1:0)+(model.config == nil ? 0:1)
        precondition(model.dashboardCount==count)
        precondition(model.dashboardWeChat.compactMap(\.memberID)==model.members.compactMap(\.memberID))
        precondition(model.tab==0 && model.memberSetup==nil)
        if model.config != nil {precondition(!model.addUser(.feishu))}
        if model.wx.bound {
            precondition(!model.addUser(.primary))
            let before=model.wx.actual
            precondition(model.addUser(.member))
            let setup=model.memberSetup!
            precondition(setup.engine==nil && setup.draft==nil && model.wx.actual==before)
            precondition(!model.addUser(.member))
            setup.cancel(in:model)
        } else {
            precondition(!model.canAddUser(.member))
            precondition(model.addUser(.primary) && model.awaitingEngine == .wechat)
            precondition(!model.wx.checking && !model.wx.showingQR)
            model.backFromPage()
            precondition(model.awaitingEngine == nil)
        }
        let menu=NSHostingController(rootView:AddUserMenu(m:model))
        let menuSize=menu.sizeThatFits(in:CGSize(width:350,height:500))
        precondition(menuSize.width<=351 && menuSize.height<=490)
        for account in model.members {
            model.navigate(3,account:account)
            precondition(model.detail == .connection && model.routedWeChatAccount===account)
            precondition(model.weChatRoute?.fromUserList==true)
            let detail=NSHostingController(rootView:WindowRoot(m:model))
            let size=detail.sizeThatFits(in:CGSize(width:760,height:555))
            precondition(size.width<=761 && size.height<=556)
            for section in [ChannelSection.workspace,.history] {
                model.navigate(3,section:section,account:account)
                precondition(model.detail==section && model.routedWeChatAccount===account)
                model.backFromPage()
                precondition(model.detail == .connection && model.routedWeChatAccount===account)
            }
            model.backFromPage()
            precondition(model.tab==0 && model.weChatRoute==nil)
        }
        print("PASS · Per-user dashboard, channel-first setup, member detail and back navigation")
    }

    private static func accountPages(_ model:Model) {
        for (index,account) in model.members.enumerated() {
            let marker="仅成员 \(index)"
            account.events=[Activity(id:0,hour:"10:00:00",code:"ready",text:marker)]
            let page=ChannelActivity(m:model,channel:.wechat,member:account)
            precondition(page.items.map(\.text)==[marker] && page.log==account.profile?.log)
            precondition(!model.weChatAccounts.contains{$0 !== account && $0.profile?.log==page.log})
            for section in [ChannelSection.history,.workspace] {
                model.navigate(3,section:section,account:account)
                precondition(model.routedWeChatAccount===account && model.detail==section)
                let host=NSHostingController(rootView:WindowRoot(m:model))
                let size=host.sizeThatFits(in:CGSize(width:760,height:555))
                precondition(size.width<=761 && size.height<=556,"Member page overflow: \(size)")
                model.backFromPage()
                precondition(model.tab==3 && model.detail == .connection && model.returnToMember==account.memberID)
            }
        }
        model.backFromPage()
        precondition(model.tab==0 && model.returnToMember==nil && model.routedWeChatAccount==nil)
        model.navigate(3)
        print("PASS · Account-specific WeChat workspaces, activity logs, compact layout and back navigation")
    }

    // Exercise the request plan and receipt handling without sending a request
    // to a real worker or writing into anyone's runtime directory.
    private static func projectSelection(_ model:Model,privateMember a:WeChatModel,sharedMember b:WeChatModel,
                                         work:Project,unshared:Project)throws {
        let saved=b.profile!,own=a.memberWorkspace!,shared=b.memberWorkspace!
        model.navigate(Channel.wechat.id,section:.workspace,account:b)
        precondition(model.detail == .workspace && model.routedWeChatAccount===b)
        precondition(model.projectOptions(.feishu)==[work,unshared] && model.projectOptions(.wechat)==[work,unshared])
        precondition(model.projectOptions(.wechat,member:a)==[own])
        precondition(model.projectOptions(.wechat,member:b)==[shared,work])
        precondition(model.projectOptions(.feishu,member:b).isEmpty)
        precondition(model.projectOptions(.wechat,member:model.wx).isEmpty)
        a.health.pid=121;a.health.projectIndex=1;a.health.project=work.title
        b.health.pid=122;b.health.projectIndex=0
        precondition(model.currentProject(.wechat,member:a)==nil && model.projectTitle(.wechat,member:a) != work.title)
        precondition(model.currentProject(.wechat,member:b)==shared)
        precondition(!model.canSwitch(.wechat,member:b))
        let at=time()
        precondition(model.projectRequest(work,in:.wechat,member:a,at:at)==nil)
        precondition(model.projectRequest(unshared,in:.wechat,member:b,at:at)==nil)
        precondition(model.projectRequest(own,in:.wechat,member:b,at:at)==nil)
        let request=model.projectRequest(work,in:.wechat,member:b,at:at)!
        precondition(request.index==1 && request.pid==122 && request.target?.directory==saved.directory)
        precondition(request.target?.memberID==b.memberID && request.target?.directory != a.profile?.directory)
        precondition(request.target?.engine==b.actual)
        var stale=b.health
        stale.engine = .antigravity
        precondition(request.result(stale,now:at) == .unknown)
        let wire=try JSONSerialization.jsonObject(with:JSONEncoder().encode(request)) as! [String:Any]
        precondition(Set(wire.keys)==["pid","at","index"])
        func pending() {
            model.selection=request
            model.selectionTarget=request.target
            model.selectionChannel = .wechat
            model.selectionFailed=false
            model.selectionMessage="切换中"
        }
        pending()
        precondition(model.isSelecting(.wechat,member:b) && !model.isSelecting(.wechat,member:a))
        precondition(!model.canSwitchMemberEngine(b) && model.canSwitchMemberEngine(a))
        precondition(!model.isSelecting(.wechat) && !model.isSelecting(.feishu))
        precondition(!model.renameMemberWorkspace(b,name:"等待回执时禁止修改名称"))
        // Deliberately collide every wire field in unrelated heartbeats.
        var receipt=b.health
        receipt.projectRequestAt=at;receipt.projectRequestOK=true;receipt.projectIndex=1
        model.wx.health=receipt;model.health=receipt;a.health=receipt
        model.reconcileProject()
        precondition(model.selection != nil && model.projectFeedback(.wechat,member:b)=="切换中")
        precondition(model.projectFeedback(.wechat,member:a)==nil && model.projectFeedback(.wechat)==nil)
        b.health=receipt
        model.reconcileProject()
        precondition(model.selection==nil && !model.selectionFailed && model.currentProject(.wechat,member:b)==work)
        precondition(model.projectFeedback(.wechat,member:b)?.contains(work.title)==true)
        precondition(model.projectFeedback(.wechat,member:a)==nil && model.projectFeedback(.feishu)==nil)
        for change in 0..<6 {
            pending()
            var changed=saved
            switch change {
            case 0:changed.key=UUID()
            case 1:changed.memberAccessAt=at+1
            case 2:changed.projects=[shared];changed.memberAccess = .private
            case 4:changed.engine = .antigravity;changed.bin="/test/agy"
            case 5:changed.memberEngineAt=at+1
            default:break
            }
            let replacement=WeChatModel(memberID:b.memberID,memberName:b.memberName,restored:changed)
            replacement.health=receipt
            model.members=change==3 ? [a]:[a,replacement]
            if change==0 || change==3 {precondition(model.routedWeChatAccount==nil)}
            model.reconcileProject()
            precondition(model.selection==nil && model.selectionFailed)
            precondition(model.projectFeedback(.wechat,member:replacement)==nil && model.projectFeedback(.wechat)==nil)
            precondition(model.projectOptions(.wechat,member:b).isEmpty && model.projectRequest(work,in:.wechat,member:b,at:at)==nil)
            model.members=[a,b]
        }
        model.selectionMessage="";model.selectionFailed=false;model.selectionTarget=nil;model.selectionChannel=nil
        model.wx.health=Health();model.health=Health();a.health=Health();b.health=Health()
        model.backFromPage()
        precondition(model.detail == .connection && model.returnToMember==b.memberID)
    }
}
