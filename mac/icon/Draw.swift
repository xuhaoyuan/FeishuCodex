import CoreGraphics
import ImageIO
import Foundation

let cs = CGColorSpace(name: CGColorSpace.sRGB)!
func color(_ rgb: Int, _ alpha: CGFloat = 1.0) -> CGColor {
    let values = [CGFloat(rgb >> 16 & 255)/255, CGFloat(rgb >> 8 & 255)/255, CGFloat(rgb & 255)/255, alpha]
    return CGColor(colorSpace:cs, components: values)!
}
func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint {CGPoint(x:x,y:y)}
func bitmap(_ size: Int, _ name: String, _ base: CGFloat, render: (CGContext)->Void) {
    let ctx = CGContext(data:nil, width:size, height:size, bitsPerComponent:8, bytesPerRow:size*4, space:cs, bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.translateBy(x:0,y:CGFloat(size))
    ctx.scaleBy(x:CGFloat(size)/base,y:-CGFloat(size)/base)
    render(ctx)
    let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath:name) as CFURL, "public.png" as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
    precondition(CGImageDestinationFinalize(dest))
}
func grad(_ cols: [CGColor], _ locs:[CGFloat]? = nil) -> CGGradient {
    CGGradient(colorsSpace:cs, colors:cols as CFArray, locations:locs)!
}
func bar(_ c: CGContext, _ path: CGPath, _ colors:[CGColor], _ start: CGPoint, _ end: CGPoint, _ locs:[CGFloat]? = nil) {
    c.saveGState()
    c.addPath(path); c.clip()
    c.drawLinearGradient(grad(colors, locs), start:start, end:end, options:[.drawsBeforeStartLocation,.drawsAfterEndLocation])
    c.restoreGState()
}
func glow(_ c: CGContext, _ path: CGPath, _ rgb:Int, _ alpha:CGFloat, _ origin: CGPoint, _ r: CGFloat) {
    c.saveGState()
    c.addPath(path); c.clip()
    c.drawRadialGradient(grad([color(rgb,alpha), color(rgb,alpha*0.47),color(rgb,0)], [0,0.6,1]), startCenter:origin, startRadius:0, endCenter:origin, endRadius:r,options:[])
    c.restoreGState()
}
func fill(_ c: CGContext, _ path: CGPath, _ rgb: Int, _ a:CGFloat = 1, _ offset: CGFloat = 0) {
    c.saveGState()
    c.translateBy(x:0,y:offset)
    c.addPath(path);c.setFillColor(color(rgb,a));c.fillPath()
    c.restoreGState()
}
func shadow(_ c: CGContext, _ path:CGPath, _ rgb:Int, _ alpha: CGFloat, _ blur:CGFloat, _ dy:CGFloat, _ base:CGFloat) {
    let k = CGFloat(c.width)/base
    c.saveGState()
    c.setShadow(offset:CGSize(width:0,height:-dy*k),blur:blur*k,color:color(rgb,alpha))
    fill(c,path,rgb)
    c.restoreGState()
}
func stroke(_ c: CGContext, _ path:CGPath, _ w:CGFloat, _ cols:[CGColor], _ start:CGPoint, _ end:CGPoint) {
    let rim = path.copy(strokingWithWidth:w, lineCap:.round, lineJoin:.round, miterLimit:1.0)
    bar(c,rim,cols,start,end)
}
// Three cubic sections per corner maintain the long, gentle blend of a macOS icon.
func tile(_ inset:CGFloat) -> CGPath {
    let h:CGFloat = 512-inset, bend:CGFloat = h * 0.775
    let result=CGMutablePath()
    for n in 0..<4 {
        func point(_ x:CGFloat,_ y:CGFloat)->CGPoint {
            let u=h-x*bend, v = -h+y*bend
            switch n {case 0:return p(512+u,512+v);case 1:return p(512-v,512+u);case 2:return p(512-u,512-v);default:return p(512+v,512-u)}
        }
        if n==0 { result.move(to:point(1,0)) } else { result.addLine(to:point(1,0)) }
        result.addCurve(to:point(0.3334,0.0707),control1:point(0.674,0),control2:point(0.511,0))
        result.addCurve(to:point(0.0707,0.3334),control1:point(0.2103,0.1197),control2:point(0.1197,0.2103))
        result.addCurve(to:point(0,1),control1:point(0,0.511),control2:point(0,0.674))
    }
    result.closeSubpath()
    return result
}
func bubble() -> CGPath {
    let path=CGMutablePath()
    path.move(to:p(401,270))
    path.addLine(to:p(623,270))
    path.addCurve(to:p(783,430),control1:p(738,270),control2:p(783,315))
    path.addLine(to:p(783,519))
    path.addCurve(to:p(623,679),control1:p(783,634),control2:p(738,679))
    path.addLine(to:p(495,679))
    path.addCurve(to:p(457,694),control1:p(478,679),control2:p(469,685))
    path.addLine(to:p(363,764))
    path.addCurve(to:p(330,745),control1:p(346,777),control2:p(329,767))
    path.addLine(to:p(333,674))
    path.addCurve(to:p(325,663),control1:p(333,668),control2:p(330,665))
    path.addCurve(to:p(241,519),control1:p(269,642),control2:p(241,599))
    path.addLine(to:p(241,430))
    path.addCurve(to:p(401,270),control1:p(241,315),control2:p(286,270))
    path.closeSubpath()
    return path
}
func signs(_ a: CGPoint, _ b:CGPoint, _ d:CGPoint, _ e:CGPoint, _ f:CGPoint, _ w: CGFloat) -> CGPath {
    let path=CGMutablePath()
    path.move(to:a); path.addLine(to:b);path.addLine(to:d)
    path.move(to:e);path.addLine(to:f)
    return path.copy(strokingWithWidth:w,lineCap:.round,lineJoin:.round,miterLimit:1.0)
}
func render(_ size:Int, _ name:String) {
    bitmap(size,name,1024) { c in
        let body = tile(100)
        shadow(c,body,0x0b1e3c,0.26,29,15,1024)
        shadow(c,body,0x122346,0.16,7,4,1024)
        bar(c,body,[color(0x1BAFCB),color(0x2164EB),color(0x263DD1),color(0x212883)],p(752,97),p(298,930),[0,0.39,0.69,1])
        glow(c,body,0x35F3DA,0.91,p(877,138),562)
        glow(c,body,0x3F9FFF,0.91,p(214,81),556)
        glow(c,body,0x6334CF,0.65,p(44,780),458)
        glow(c,body,0x142178,0.49,p(709,946),462)
        glow(c,body,0x0735AA,0.32,p(345,604),309)
        if size>=64 {
            stroke(c,tile(103.5),6,[color(0xffffff,0.47),color(0xffffff,0.06),color(0x090e55,0.2)],p(423,98),p(660,919))
            stroke(c,tile(101),2,[color(0x0d5db4,0.19),color(0x0b1759,0.36)],p(542,104),p(512,924))
        }
        let mark = bubble()
        shadow(c,mark,0x090f68,0.32,53,29,1024)
        shadow(c,mark,0x0e219b,0.23,12,13,1024)
        fill(c,mark,0xb5ccf8,1,6)
        bar(c,mark,[color(0xffffff),color(0xf8fcff),color(0xdceaff)],p(633,294),p(508,749),[0,0.52,1])
        if size>32 {stroke(c,mark,4,[color(0xffffff,0.88),color(0xe5f5ff,0.77)],p(488,277),p(510,701))}
        let glyph = signs(p(369,387),p(462,475),p(369,563),p(533,563),p(655,563),size<64 ? 67:57)
        fill(c,glyph,0xffffff,0.85,4)
        if size>32 {fill(c,glyph,0x0d3284,0.7,-2)}
        bar(c,glyph,[color(0x1657C6),color(0x2354E5),color(0x2D4CDF)],p(630,352),p(373,602))

    }
}
func template(_ size:Int,_ name:String) {
    bitmap(size,name,18) { c in
        let path=CGMutablePath()
        path.move(to:p(5,2));path.addLine(to:p(13,2))
        path.addCurve(to:p(17,6),control1:p(15.8,2),control2:p(17,3.2))
        path.addLine(to:p(17,10))
        path.addCurve(to:p(13,14),control1:p(17,12.8),control2:p(15.8,14))
        path.addLine(to:p(8.4,14));path.addLine(to:p(5.1,16.45))
        path.addCurve(to:p(4,15.93),control1:p(4.59,16.85),control2:p(4,16.6))
        path.addLine(to:p(4,13.93));path.addCurve(to:p(1,10),control1:p(2.14,13.58),control2:p(1,12.45))
        path.addLine(to:p(1,6));path.addCurve(to:p(5,2),control1:p(1,3.2),control2:p(2.2,2))
        path.closeSubpath()
        fill(c,path,0x000000)
        c.setBlendMode(.clear)
        c.addPath(signs(p(5.1,5.45),p(7.8,8.2),p(5.1,10.95),p(10,10.95),p(13,10.95),1.95));c.fillPath()
    }
}
for s in [16,32,128,256,512] {
    render(s,"AppIcon.iconset/icon_\(s)x\(s).png")
    render(s*2,"AppIcon.iconset/icon_\(s)x\(s)@2x.png")
}
render(512,"preview.png")
template(18,"Status.png");template(36,"Status@2x.png")
template(216,"template-debug.png")
