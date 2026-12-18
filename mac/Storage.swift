import Foundation
import Darwin

enum AppStorage {
    enum Problem:Error {case busy, conflict, unsafe}
    static let parent = home.appendingPathComponent("Library/Application Support")
    private static let pending = ".agentlink-paths-pending"

    // Read-only CLI invocations may precede the first launch of the new app.
    static func current(in parent:URL)->URL {
        let old=parent.appendingPathComponent("FeishuCodex")
        let new=parent.appendingPathComponent("AgentLink")
        return fm.fileExists(atPath:old.path) && !fm.fileExists(atPath:new.path) ? old:new
    }
    private static func item(_ url:URL)throws -> stat? {
        var info=stat()
        if lstat(url.path,&info)==0 {return info}
        if errno==ENOENT {return nil}
        throw Problem.unsafe
    }
    private static func directory(_ url:URL)throws -> Bool {
        guard let info=try item(url) else {return false}
        guard info.st_mode & S_IFMT == S_IFDIR,info.st_uid==getuid(),
              info.st_mode & 0o022 == 0 else {throw Problem.unsafe}
        return true
    }
    private static func lock(_ dir:URL)throws -> Int32 {
        let fd=Darwin.open(dir.appendingPathComponent("app.lock").path,O_CREAT|O_RDWR|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK,0o600)
        guard fd>=0 else {throw Problem.unsafe}
        var info=stat()
        guard fstat(fd,&info)==0,info.st_mode & S_IFMT == S_IFREG,info.st_uid==getuid(),info.st_nlink==1 else {
            close(fd);throw Problem.unsafe
        }
        guard flock(fd,LOCK_EX|LOCK_NB)==0 else {close(fd);throw Problem.busy}
        return fd
    }
    // Hold the exact same lock inode across the exclusive directory rename
    // and throughout this app's lifetime. Never copy or merge user directories.
    static func prepare(in parent:URL)throws -> Int32 {
        let old=parent.appendingPathComponent("FeishuCodex")
        let new=parent.appendingPathComponent("AgentLink")
        let moving=try directory(old)
        let exists=try directory(new)
        if moving && exists {throw Problem.conflict}
        if !moving && !exists {try secureDir(new)}
        let source=moving ? old:new
        guard try directory(source) else {throw Problem.unsafe}
        let fd=try lock(source)
        do {
            let marker=source.appendingPathComponent(pending)
            let resuming=try item(marker) != nil
            guard moving || resuming else {return fd}
            let updates=try changes(in:source,from:old.path,to:new.path)
            if moving {
                // A power loss after rename is recoverable. The next launch
                // finishes only the remaining path substitutions.
                if !resuming {try Data().write(to:marker,options:.withoutOverwriting)}
                guard renamex_np(old.path,new.path,UInt32(RENAME_EXCL))==0 else {throw Problem.conflict}
            }
            for (relative,bytes) in updates {
                try bytes.write(to:new.appendingPathComponent(relative),options:.atomic)
            }
            guard unlink(new.appendingPathComponent(pending).path)==0 else {throw Problem.unsafe}
            return fd
        } catch {close(fd);throw error}
    }
    private static func changes(in root:URL,from old:String,to new:String)throws -> [(String,Data)] {
        var files=["settings.json"]
        if try directory(root.appendingPathComponent("wechat")) {
            files.append("wechat/settings.json")
            let members=root.appendingPathComponent("wechat/members")
            if try directory(members) {
                for name in try fm.contentsOfDirectory(atPath:members.path) where UUID(uuidString:name) != nil {
                    if try directory(members.appendingPathComponent(name)) {
                        files.append("wechat/members/"+name+"/settings.json")
                    }
                }
            }
        }
        var result=[(String,Data)]()
        for relative in files {
            let file=root.appendingPathComponent(relative)
            guard let info=try item(file) else {continue}
            guard info.st_mode & S_IFMT == S_IFREG,info.st_nlink==1,info.st_uid==getuid(),
                  info.st_size<=8*1024*1024,
                  var json=try JSONSerialization.jsonObject(with:Data(contentsOf:file)) as? [String:Any]
            else {throw Problem.unsafe}
            var changed=false
            func update(_ key:String,in obj:inout [String:Any]) {
                guard let path=obj[key] as? String,path==old || path.hasPrefix(old+"/") else {return}
                obj[key]=new+path.dropFirst(old.count)
                changed=true
            }
            for key in ["node","codex","agy","lark","bin","alternateBin"] {update(key,in:&json)}
            if var projects=json["projects"] as? [[String:Any]] {
                for i in projects.indices {update("cwd",in:&projects[i])}
                json["projects"]=projects
            }
            if changed {
                result.append((relative,try JSONSerialization.data(withJSONObject:json,options:[.prettyPrinted,.sortedKeys,.withoutEscapingSlashes])))
            }
        }
        return result
    }
}
