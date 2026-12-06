// Draws the Tincan app icon (1024 px PNG): a plain tin can with a string, on a dark tile.
// Usage: swift mac/make-icon.swift out.png
import Cocoa

let size: CGFloat = 1024
let img = NSImage(size: NSSize(width: size, height: size))
img.lockFocus()
let ctx = NSGraphicsContext.current!.cgContext

// Tile: Apple's icon grid leaves ~100 px margin on a 1024 canvas.
let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
let tilePath = NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185)
NSColor(calibratedRed: 0.13, green: 0.16, blue: 0.20, alpha: 1).setFill()
tilePath.fill()

// String: leaves the top of the can and curves out to the upper right.
let string = NSBezierPath()
string.move(to: NSPoint(x: 470, y: 690))
string.curve(to: NSPoint(x: 924, y: 760), controlPoint1: NSPoint(x: 520, y: 840), controlPoint2: NSPoint(x: 760, y: 640))
string.lineWidth = 14
string.lineCapStyle = .round
NSColor(calibratedRed: 0.93, green: 0.72, blue: 0.38, alpha: 1).setStroke()
ctx.saveGState()
tilePath.addClip()
string.stroke()
ctx.restoreGState()

// Can body.
let metal = NSColor(calibratedRed: 0.86, green: 0.88, blue: 0.90, alpha: 1)
let shade = NSColor(calibratedRed: 0.70, green: 0.73, blue: 0.77, alpha: 1)
let bodyRect = NSRect(x: 330, y: 270, width: 280, height: 400)
metal.setFill()
NSBezierPath(rect: bodyRect).fill()
NSBezierPath(ovalIn: NSRect(x: bodyRect.minX, y: bodyRect.minY - 45, width: bodyRect.width, height: 90)).fill()

// Ridges.
shade.setStroke()
for y in [400.0, 540.0] {
  let r = NSBezierPath()
  r.move(to: NSPoint(x: bodyRect.minX, y: y))
  r.curve(to: NSPoint(x: bodyRect.maxX, y: y), controlPoint1: NSPoint(x: bodyRect.minX + 40, y: y - 52), controlPoint2: NSPoint(x: bodyRect.maxX - 40, y: y - 52))
  r.lineWidth = 10
  r.stroke()
}

// Open top.
let top = NSRect(x: bodyRect.minX, y: bodyRect.maxY - 45, width: bodyRect.width, height: 90)
metal.setFill(); NSBezierPath(ovalIn: top).fill()
shade.setFill(); NSBezierPath(ovalIn: top.insetBy(dx: 18, dy: 10)).fill()
// Knot in the middle of the opening.
NSColor(calibratedRed: 0.93, green: 0.72, blue: 0.38, alpha: 1).setFill()
NSBezierPath(ovalIn: NSRect(x: 458, y: 680, width: 24, height: 20)).fill()

img.unlockFocus()
let rep = NSBitmapImageRep(data: img.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
