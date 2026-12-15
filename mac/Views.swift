import AppKit
import SwiftUI
let ink=Color(red:0.17,green:0.38,blue:0.88)
let teal=Color(red:0.02,green:0.66,blue:0.48)
extension Model{
    var tone:Color {
        if workerOnline { return health.activity=="approval" ? .orange : busy ? .blue : teal }
        if checking || changing {return .blue}
        return !problem.isEmpty ? .orange : .secondary
    }
    var person:String { report.name.isEmpty ? (config==nil ? "未绑定" : "本人") : report.name }
    var isLocked:Bool{checking || changing || !authState.isEmpty}
}
struct Panel<Content:View>:View{
    @ViewBuilder var content:()->Content
    var body:some View{
        content().background(RoundedRectangle(cornerRadius:14,style:.continuous).fill(Color(nsColor:.controlBackgroundColor)))
            .overlay(RoundedRectangle(cornerRadius:14,style:.continuous).strokeBorder(Color.primary.opacity(0.085),lineWidth:0.8))
    }
}
struct Mark:View {
    var icon:String
    var tint:Color
    var size:CGFloat=32
    var body:some View{
        Image(systemName:icon).font(.system(size:size*0.48,weight:.medium)).foregroundColor(tint)
        .frame(width:size,height:size).background(tint.opacity(0.105),in:RoundedRectangle(cornerRadius:size*0.29,style:.continuous))
    }
}
struct Dot:View{
    var color:Color
    var body:some View {
        Circle().fill(color).frame(width:9,height:9).padding(4).background(Circle().fill(color.opacity(0.14)))
    }
}
struct ServiceButton:View{
    @ObservedObject var m:Model
    var body:some View{
        if m.busy {
            Button(action:{m.interrupt()}){Label(m.health.activity=="approval" ? "拒绝并中断":"中断任务",systemImage:"stop.fill")}
                .disabled(["stopping","uploading"].contains(m.health.activity))
        }else if m.enabled {
            Button(action:{m.stop()}){Label("暂停服务",systemImage:"pause.fill")}.disabled(m.changing || m.checking)
        }else if m.needsSetup {
            Button("配置连接"){m.tab=2}.buttonStyle(.borderedProminent)
        }else{
            Button(action:{m.check(activate:true)}){Label("启动服务",systemImage:"play.fill")}.buttonStyle(.borderedProminent).disabled(m.isLocked)
        }
    }
}
struct WindowRoot:View {
    @ObservedObject var m:Model
    var body:some View{
        VStack(spacing:0) {
            HStack(spacing:8){
                Image(nsImage:NSApp.applicationIconImage).resizable().frame(width:38,height:38)
                Text("FeishuCodex").font(.system(size:17,weight:.semibold,design:.rounded))
                Spacer()
                Picker("页面",selection:$m.tab) {
                    Text("概览").tag(0);Text("工作区").tag(1);Text("设置").tag(2)
                }.labelsHidden().pickerStyle(.segmented).frame(width:250)
                Spacer()
                Button{m.check()}label:{Label(m.checking ? "正在检测":"检查连接",systemImage:"arrow.clockwise")}.disabled(m.isLocked || m.busy)
                  .frame(width:154,alignment:.trailing)
            }.padding(.horizontal,24).padding(.top,6).padding(.bottom,16)
            Divider()
            Group {
                switch m.tab{
                case 1:ProjectsPane(m:m)
                case 2:ConfigPane(m:m)
                default:Overview(m:m)
                }
            }.frame(maxWidth:.infinity,maxHeight:.infinity)
            Divider()
            HStack {
                Image(systemName:"lock.shield").foregroundColor(.secondary)
                Text("仅本人私聊").foregroundColor(.secondary)
                Spacer()
                Text("登录 Mac 后自动启动")
                Toggle("",isOn:Binding(get:{m.login},set:{m.setLogin($0)})).toggleStyle(.switch).controlSize(.small).labelsHidden()
            }.font(.system(size:12)).padding(.horizontal,26).frame(height:45)
        }.background(Color(nsColor:.windowBackgroundColor)).frame(minWidth:760,idealWidth:800,minHeight:555,idealHeight:575)
    }
}
struct Overview:View {
    @ObservedObject var m:Model
    func item(_ image:String,_ color:Color,_ name:String,_ text:String)->some View{
        HStack(spacing:11){
            Mark(icon:image,tint:color,size:34)
            VStack(alignment:.leading,spacing:4){
                Text(name).font(.system(size:12)).foregroundColor(.secondary)
                Text(text).font(.system(size:14,weight:.medium)).lineLimit(1).truncationMode(.middle).help(text)
            }
            Spacer(minLength:0)
        }.frame(maxWidth:.infinity,alignment:.leading)
    }
    var body:some View{
        VStack(alignment:.leading,spacing:18){
            Panel{
                VStack(spacing:0){
                    HStack(spacing:12){
                        Dot(color:m.tone)
                        VStack(alignment:.leading,spacing:6){
                            Text(m.workerOnline ? (m.busy ? m.activity:"服务在线") : m.label)
                                .font(.system(size:23,weight:.semibold))
                            Text(subtitle).foregroundColor(m.problem.isEmpty ? .secondary:.orange).lineLimit(2)
                                .fixedSize(horizontal:false,vertical:true).font(.system(size:13))
                        }
                        Spacer(minLength:8)
                        ServiceButton(m:m).controlSize(.large)
                    }.padding(.horizontal,22).frame(height:103)
                    .background(LinearGradient(colors:[m.tone.opacity(0.09),Color.blue.opacity(0.025)],startPoint:.topLeading,endPoint:.bottomTrailing))
                    Divider()
                    HStack(spacing:18){
                        item("paperplane.fill",.blue,"飞书 · "+(m.workerOnline ? "已连接":"未连接"),m.person)
                        Divider().frame(height:34)
                        item("terminal.fill",.indigo,"Codex",m.report.codexReady ? "已登录" : m.checking ? "检测中":"待检查")
                        Divider().frame(height:34)
                        item("folder.fill",.orange,"当前工作区",m.liveName)
                    }.padding(.horizontal,23).frame(height:83)
                }.clipShape(RoundedRectangle(cornerRadius:14,style:.continuous))
            }
            HStack{
                Text("最近活动").font(.system(size:15,weight:.semibold))
                Spacer()
                Button("查看记录"){NSWorkspace.shared.open(file("service.log"))}.buttonStyle(.link).font(.system(size:12)).disabled(m.events.isEmpty)
            }.padding(.horizontal,3).padding(.top,4)
            Panel{
                if m.events.isEmpty {
                    VStack(spacing:10){Image(systemName:"clock.arrow.circlepath").font(.title2);Text("连接后，最近的任务和服务状态会出现在这里。")}.foregroundColor(.secondary).frame(maxWidth:.infinity,maxHeight:.infinity)
                }else{
                    ScrollView{
                        LazyVStack(spacing:0){
                            ForEach(m.events){ e in
                                HStack(spacing:11){
                                    let error=e.code.contains("error") || e.code=="writer_busy"
                                    Image(systemName:error ? "exclamationmark.circle":eventIcon(e.code)).foregroundStyle(error ? Color.orange:Color.secondary).frame(width:18)
                                    Text(e.text).lineLimit(1).font(.system(size:13)); Spacer()
                                    Text(e.hour).font(.system(size:12,design:.monospaced)).foregroundColor(.secondary)
                                }.frame(height:39)
                                if e.id != m.events.last?.id{Divider().padding(.leading,30)}
                            }
                        }.padding(.horizontal,18).padding(.vertical,3)
                    }
                }
            }.frame(maxHeight:.infinity)
        }.padding(.horizontal,26).padding(.top,22).padding(.bottom,20)
    }
    var subtitle:String{
        if !m.problem.isEmpty{return m.problem}
        if m.health.activity=="approval" {return "请在飞书私聊里核对并确认操作。"}
        if m.busy{return "正在处理来自飞书的任务。"}
        if m.workerOnline {return "在飞书私聊机器人即可开始。关掉窗口后，服务仍会在菜单栏运行。"}
        if m.needsSetup {return "请在设置里完成本机 Codex 和飞书账号的绑定。"}
        if m.checking || m.enabled {return "正在检查本机账号和飞书长连接。"}
        return "服务已暂停，暂不接收新任务。"
    }
    func eventIcon(_ c:String)->String{
        switch c {
        case "ready","starting":return "antenna.radiowaves.left.and.right"
        case "result_delivered","turn_completed":return "checkmark.circle"
        case "owner_message":return "bubble.left"
        case "turn_start":return "play.circle"
        case "stopping","turn_cancelled":return "stop.circle"
        default:return "clock"
        }
    }
}
struct ProjectsPane:View{
    @ObservedObject var m:Model
    @State var query=""
    var filtered:[Project]{m.projects.filter{query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) || $0.cwd.localizedCaseInsensitiveContains(query)}}
    var body:some View{
        VStack(alignment:.leading,spacing:15){
            HStack(spacing:14){
                Text("工作区").font(.title2.bold())
                Text("\(m.projects.count)").foregroundColor(.secondary).monospacedDigit()
                Spacer()
                TextField("搜索项目或路径",text:$query).textFieldStyle(.roundedBorder).frame(width:192)
                Button{m.addProject()}label:{Label("添加目录",systemImage:"plus")}.buttonStyle(.borderedProminent).disabled(m.isLocked || m.busy)
            }
            Text(m.issue.isEmpty ? "用 /切换 项目名 指定工作目录。修改清单会重新连接飞书，移除不会删除文件。":m.issue)
                .font(.callout).foregroundColor(m.issue.isEmpty ? Color.secondary:Color.orange)
            Panel{
                ScrollView{
                    LazyVStack(spacing:0) {
                        if filtered.isEmpty {Text("没有找到工作区").foregroundColor(.secondary).padding(30)}
                        ForEach(filtered){p in
                            HStack(spacing:13){
                                Image(systemName:"folder.fill").foregroundStyle(.blue).font(.system(size:18))
                                VStack(alignment:.leading,spacing:4){
                                    HStack{
                                        Text(p.name).font(.system(size:13,weight:.medium)).lineLimit(1)
                                        if p.name==m.liveName{Text("当前").font(.caption).foregroundColor(teal)}
                                    }
                                    Text(p.display).font(.caption).foregroundColor(.secondary).lineLimit(1).truncationMode(.middle)
                                }
                                Spacer()
                                Button{browse(URL(fileURLWithPath:p.cwd))}label:{Image(systemName:"magnifyingglass")}.buttonStyle(.borderless).help("在访达中显示")
                                Button{m.remove(p)}label:{Image(systemName:"minus.circle")}.buttonStyle(.borderless)
                                    .disabled(m.projects.first==p || m.isLocked || m.busy).help("从清单移除")
                            }.frame(height:56)
                            Divider()
                        }
                    }.padding(.horizontal,16)
                }
            }
        }.padding(24)
    }
}
struct SetupCard:View {
    @ObservedObject var m:Model
    @State private var preview=false
    var body:some View{
        VStack(alignment:.leading,spacing:12){
            HStack(spacing:13) {
                Mark(icon:"sparkles",tint:ink,size:39)
                VStack(alignment:.leading,spacing:5) {
                    Text("一句话配置").font(.system(size:17,weight:.semibold))
                    Text(m.copiedSetup ? "已复制。粘贴到这台 Mac 上的 Codex 或其他本地 AI，发送即可。" :
                            "复制给这台 Mac 上的 Codex 或其他本地 AI，让它检查环境并引导连接。")
                        .fixedSize(horizontal:false,vertical:true).font(.callout).foregroundColor(.secondary)
                }
                Spacer(minLength:8)
                Button{m.copySetup()}label:{
                    Label(m.copiedSetup ? "再次复制":"复制配置指令",systemImage:m.copiedSetup ? "checkmark":"doc.on.doc")
                }.buttonStyle(.borderedProminent).controlSize(.large)
            }
            HStack(spacing:16){
                Button(preview ? "收起指令":"查看指令"){preview.toggle()}.buttonStyle(.link)
                if let url=bundle.url(forResource:"AI-SETUP",withExtension:"md"){
                    Button("查看配置规则"){NSWorkspace.shared.open(url)}.buttonStyle(.link)
                }
                Spacer()
                if m.config==nil {
                    Button("直接在本机配置"){m.beginSetup()}.disabled(m.isLocked || m.busy)
                }else{
                    Text("指令不包含账号、密钥或工作区路径").foregroundStyle(.secondary)
                }
            }.font(.callout)
            if preview {
                Text(Setup.prompt).textSelection(.enabled).fixedSize(horizontal:false,vertical:true)
                    .font(.callout).lineSpacing(3).padding(12).frame(maxWidth:.infinity,alignment:.leading)
                    .background(.background,in:RoundedRectangle(cornerRadius:8))
            }
        }.padding(17).background(LinearGradient(colors:[ink.opacity(0.10),teal.opacity(0.055)],startPoint:.topLeading,endPoint:.bottomTrailing),in:RoundedRectangle(cornerRadius:14))
            .overlay(RoundedRectangle(cornerRadius:14).strokeBorder(ink.opacity(0.15),lineWidth:0.8))
    }
}
struct ConfigPane:View{
    @ObservedObject var m:Model
    @State var advanced=false
    var body:some View{
        ScrollView{
            VStack(alignment:.leading,spacing:16){
                HStack(spacing:14){
                    Text(m.config==nil ? "欢迎使用 FeishuCodex":"本机连接").font(.title2.bold())
                    Spacer()
                    Text("v"+appVersion).font(.callout).foregroundColor(.secondary)
                    Toggle("自动检查更新",isOn:Binding(get:{m.autoUpdates},set:{m.setAutomaticChecks($0)})).controlSize(.small)
                        .help("每天检查 GitHub 上的正式版，安装前由你确认。")
                    Button("检查更新…"){m.checkUpdates()}.disabled(m.busy || m.changing)
                }
                SetupCard(m:m)
                Panel{
                    VStack(spacing:0){
                        HStack(spacing:12){
                            Mark(icon:"terminal.fill",tint:.indigo,size:34)
                            VStack(alignment:.leading,spacing:4){
                                Text("Codex").font(.headline)
                                Text(m.report.codexReady ? "使用本机已登录的 Codex 账号":"请安装并登录 Codex，再检查连接。").font(.callout).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if !m.report.codexReady{Link("安装说明",destination:codexLink)}
                            else{Label("已登录",systemImage:"checkmark.circle.fill").foregroundStyle(teal)}
                        }.frame(height:68)
                        Divider()
                        HStack(spacing:12){
                            Mark(icon:"paperplane.fill",tint:.blue,size:34)
                            VStack(alignment:.leading,spacing:4){
                                Text("飞书机器人").font(.headline)
                                Text(m.report.appId.isEmpty ? "使用自己的飞书应用，每台 Mac 单独绑定。":m.person+"  ·  应用尾号 "+String(m.report.appId.suffix(6))).font(.callout).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if !m.authState.isEmpty {
                                Button("取消授权"){m.cancelAuthorization()}
                            }else if m.report.appId.isEmpty || m.report.owner.isEmpty {
                                Button(m.report.appId.isEmpty ? "配置飞书":"登录飞书"){m.authorizeFeishu()}.disabled(m.isLocked || m.busy || m.damagedConfig)
                            }else{
                                Link("开发者后台",destination:feishuLink)
                            }
                        }.frame(height:68)
                    }.padding(.horizontal,18)
                }
                if !m.authState.isEmpty{
                    HStack{ProgressView().controlSize(.small); Text(m.authState)}
                }else if !m.issue.isEmpty{
                    Text(m.issue).foregroundColor(.orange).font(.callout).textSelection(.enabled)
                }else if !m.info.isEmpty{Text(m.info).foregroundColor(teal)}
                Text("飞书后台需启用机器人，使用长连接接收单聊和「卡片回传交互」。在私聊发送 /测试审批 可验证按钮，不会执行命令。")
                    .font(.callout).foregroundColor(.secondary).fixedSize(horizontal:false,vertical:true)
                Panel{
                    VStack(alignment:.leading,spacing:8){
                        DisclosureGroup(isExpanded:$advanced){
                            VStack(spacing:10){
                                pathRow("Codex",$m.paths.codex)
                                pathRow("飞书 CLI",$m.paths.lark)
                                pathRow("Node.js",$m.paths.node)
                                HStack{
                                    Text("只选择可信的本机程序。").foregroundColor(.secondary)
                                    Spacer()
                                    Button("自动查找"){m.paths=Paths();m.check()}
                                }.font(.callout)
                            }.padding(.top,10).disabled(m.busy || m.isLocked)
                        }label:{Text("程序路径").font(.headline)}
                    }.padding(17)
                }
                HStack{
                    Button("打开数据目录"){NSWorkspace.shared.open(store)}
                    Spacer()
                    if m.isLocked{ProgressView().controlSize(.small)}
                    Button(m.enabled ? "应用并重连":"绑定并启动"){m.check(activate:true,apply:true)}
                        .keyboardShortcut(.defaultAction).disabled(m.isLocked || m.busy)
                }.controlSize(.large)
                Text("任务在本机运行，允许工作区内编辑。需批准的命令会发回飞书。服务记录不保存聊天正文。")
                    .font(.caption).foregroundColor(.secondary)
            }.padding(25).frame(maxWidth:.infinity,alignment:.topLeading)
        }
    }
    func pathRow(_ label:String,_ value:Binding<String>)->some View{
        HStack{
            Text(label).frame(width:66,alignment:.leading)
            TextField("留空自动查找",text:value).textFieldStyle(.roundedBorder).font(.system(size:12,design:.monospaced))
            Button("选择…"){
                let panel=NSOpenPanel();panel.canChooseFiles=true;panel.canChooseDirectories=false;panel.showsHiddenFiles=true
                if panel.runModal() == .OK, let url=panel.url{value.wrappedValue=url.path}
            }
        }
    }
}
struct QuickPanel:View{
    @ObservedObject var m:Model
    var open:(Int)->Void
    var quit:()->Void
    func line(_ icon:String,_ title:String,_ value:String)->some View{
        HStack(spacing:9){Image(systemName:icon).frame(width:16).foregroundStyle(.secondary);Text(title).foregroundStyle(.secondary);Spacer();Text(value).lineLimit(1).truncationMode(.middle)}.font(.system(size:13))
    }
    var body:some View{
        VStack(alignment:.leading,spacing:14){
            HStack(spacing:8){
                Image(nsImage:NSApp.applicationIconImage).resizable().frame(width:30,height:30)
                Text("FeishuCodex").font(.system(size:15,weight:.semibold,design:.rounded))
                Spacer();Dot(color:m.tone);Text(m.label).font(.callout.weight(.medium))
            }
            Divider()
            line("paperplane","飞书",m.workerOnline ? m.person+" · 已连接":m.label)
            line("terminal","Codex",m.checking ? "检查中":m.report.codexReady ? "已登录":"待配置")
            line("folder","工作区",m.liveName)
            line("bolt","任务",m.activity)
            Text(!m.problem.isEmpty ? m.problem : m.health.activity=="approval" ? "前往飞书确认本次操作":m.recent)
                .font(.system(size:12)).foregroundColor(!m.problem.isEmpty ? .orange:.secondary)
                .frame(maxWidth:.infinity,alignment:.leading).lineLimit(3)
                .padding(10).background(Color.secondary.opacity(0.085),in:RoundedRectangle(cornerRadius:8))
            HStack{
                Button(m.needsSetup ? "配置连接":"打开主窗口"){open(m.needsSetup ? 2:0)}.buttonStyle(.borderedProminent)
                Spacer()
                if !m.needsSetup {ServiceButton(m:m)}
                Button{open(2)}label:{Image(systemName:"gearshape")}.help("设置")
            }.controlSize(.regular)
            Divider()
            HStack{
                Button("检查更新…"){m.checkUpdates()}.buttonStyle(.plain).font(.callout).disabled(m.busy || m.changing)
                Spacer()
                Text("v"+appVersion).font(.caption).foregroundColor(.secondary)
                Spacer()
                Button("退出 FeishuCodex"){quit()}.buttonStyle(.plain).font(.callout)
            }
        }.padding(17).frame(width:326)
    }
}
