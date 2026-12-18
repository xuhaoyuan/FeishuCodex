import Foundation
import Darwin

enum StorageTests {
    static func run()throws {
        let parent=URL(fileURLWithPath:"/private/tmp/AgentLinkStorage-"+UUID().uuidString)
        defer {try? fm.removeItem(at:parent)}
        let old=parent.appendingPathComponent("FeishuCodex")
        let new=parent.appendingPathComponent("AgentLink")
        let member="wechat/members/"+UUID().uuidString
        let dir=old.appendingPathComponent(member+"/workspace")
        try secureDir(dir)
        let statBefore=try fm.attributesOfItem(atPath:dir.path)[.systemFileNumber] as! NSNumber
        let payload=Data(old.path.utf8)
        try payload.write(to:dir.appendingPathComponent("settings.json"))
        try payload.write(to:old.appendingPathComponent("state.json"))
        let foreign=old.path+"2/outside"
        let obj:[String:Any]=["bin":old.path+"/tools/agy","alternateBin":"/usr/bin/other",
            "node":foreign,"owner":old.path,"projects":[["name":old.path,"cwd":dir.path],["cwd":foreign]],
            "memberAccessAt":Int64(1840000000000),"memberAccess":"private","enabled":true]
        let bytes=try JSONSerialization.data(withJSONObject:obj)
        for file in ["settings.json","wechat/settings.json",member+"/settings.json"] {
            try bytes.write(to:old.appendingPathComponent(file))
        }
        precondition(AppStorage.current(in:parent).path==old.path)
        let lock=Darwin.open(old.appendingPathComponent("app.lock").path,O_CREAT|O_RDWR,0o600)
        precondition(lock>=0 && flock(lock,LOCK_EX|LOCK_NB)==0)
        do {_=try AppStorage.prepare(in:parent);preconditionFailure()} catch AppStorage.Problem.busy {}
        close(lock)
        try secureDir(new)
        do {_=try AppStorage.prepare(in:parent);preconditionFailure()} catch AppStorage.Problem.conflict {}
        try fm.removeItem(at:new)
        try fm.createSymbolicLink(at:new,withDestinationURL:old)
        do {_=try AppStorage.prepare(in:parent);preconditionFailure()} catch AppStorage.Problem.unsafe {}
        try fm.removeItem(at:new)
        let config=old.appendingPathComponent("settings.json")
        try fm.removeItem(at:config)
        try fm.createSymbolicLink(at:config,withDestinationURL:dir.appendingPathComponent("settings.json"))
        do {_=try AppStorage.prepare(in:parent);preconditionFailure()} catch AppStorage.Problem.unsafe {}
        try fm.removeItem(at:config)
        try bytes.write(to:config)
        let fd=try AppStorage.prepare(in:parent)
        precondition(!fm.fileExists(atPath:old.path) && AppStorage.current(in:parent).path==new.path)
        do {_=try AppStorage.prepare(in:parent);preconditionFailure()} catch AppStorage.Problem.busy {}
        close(fd)
        let moved=new.appendingPathComponent(member+"/workspace")
        let statAfter=try fm.attributesOfItem(atPath:moved.path)[.systemFileNumber] as! NSNumber
        precondition(statBefore==statAfter)
        for file in [moved.appendingPathComponent("settings.json"),new.appendingPathComponent("state.json")] {
            let data=try Data(contentsOf:file)
            precondition(data==payload)
        }
        for file in ["settings.json","wechat/settings.json",member+"/settings.json"] {
            let data=try Data(contentsOf:new.appendingPathComponent(file))
            let dict=try JSONSerialization.jsonObject(with:data) as! [String:Any]
            let projects=dict["projects"] as! [[String:String]]
            precondition(dict["bin"] as? String==new.path+"/tools/agy" && dict["owner"] as? String==old.path)
            precondition(dict["node"] as? String==foreign && projects[1]["cwd"]==foreign)
            precondition(projects[0]["name"]==old.path && projects[0]["cwd"]==moved.path)
            precondition(dict["memberAccessAt"] as? Int64==1840000000000 && dict["memberAccess"] as? String=="private")
        }
        // Simulate one remaining config write after an interrupted rename.
        let marker=new.appendingPathComponent(".agentlink-paths-pending")
        try Data().write(to:marker)
        try bytes.write(to:new.appendingPathComponent("settings.json"))
        close(try AppStorage.prepare(in:parent))
        close(try AppStorage.prepare(in:parent))
        let again=try Data(contentsOf:new.appendingPathComponent("settings.json"))
        let after=try JSONSerialization.jsonObject(with:again) as! [String:Any]
        precondition(!fm.fileExists(atPath:marker.path) && after["bin"] as? String==new.path+"/tools/agy")
        try fm.removeItem(at:new)
        close(try AppStorage.prepare(in:parent))
        precondition(fm.fileExists(atPath:new.path) && !fm.fileExists(atPath:old.path))
        print("PASS · 原地迁移、成员目录身份、锁与冲突保护、中断恢复及全新安装")
    }
}
