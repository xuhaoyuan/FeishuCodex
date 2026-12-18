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
        let original=try JSONDecoder().decode(WeChatProfile.self,from:legacy)
        let originalBody=try JSONSerialization.jsonObject(with:original.bootData(personal)) as! [String:Any]
        precondition(originalBody["memberID"]==nil && originalBody["memberAccess"]==nil)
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
            var changed=loaded
            changed.renewAccess()
            let next=try JSONSerialization.jsonObject(with:changed.bootData(family)) as! [String:Any]
            precondition((next["memberAccessAt"] as? Int64 ?? 0) > family.boundAt && next["boundAt"] as? Int64 == family.boundAt)
            let dirs=payload["projects"] as! [[String:String]]
            precondition(dirs.first?["cwd"]==root.cwd && dirs.count==(level == .private ? 1:2))
            let updated=WeChatMembers.projects(id:first,access:level,available:[another])
            precondition(updated == (level == .private ? [root]:[root,another]))
            let restored=WeChatModel(memberID:first,memberName:label,restored:loaded)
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
        malformed=shared;malformed.engine = .antigravity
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
        precondition(model.shownChannels.contains(.wechat) && model.weChatEnabled)
        model.navigate(3)
        active.showingQR=true
        model.navigate(4)
        precondition(model.tab==3 && model.weChatPairing && model.channelBusy)
        active.showingQR=false
        let panel=NSHostingController(rootView:WeChatMembersPanel(m:model))
        let size=panel.sizeThatFits(in:CGSize(width:700,height:900))
        precondition(size.width<=701 && size.height<=901 && size.height>0,"Member list overflow: \(size)")
        let quick=NSHostingController(rootView:QuickChannel(m:model,channel:.wechat,open:{_,_ in}))
        let row=quick.sizeThatFits(in:CGSize(width:292,height:300))
        precondition(row.width<=293 && row.height<150,"Member quick row overflow: \(row)")
        print("PASS · WeChat member isolation, scopes, names, identity checks, legacy settings, lifecycle and layout")
    }
}
