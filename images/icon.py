# Draws images/icon.png: python3 images/icon.py images/icon.png (needs Pillow).
import sys
from PIL import Image, ImageDraw
S = 1024
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
# background: rounded square with vertical gradient
bg = Image.new("RGBA", (S, S))
top, bot = (40, 52, 92), (22, 28, 52)
for y in range(S):
    t = y / S
    bg.paste(tuple(int(a + (b - a) * t) for a, b in zip(top, bot)) + (255,), (0, y, S, y + 1))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle((32, 32, S - 32, S - 32), radius=200, fill=255)
img.paste(bg, (0, 0), mask)
d = ImageDraw.Draw(img)
line = (200, 210, 235, 255)
accent = (120, 220, 170, 255)
side = (255, 170, 90, 255)
W = 56
xm, xb = 400, 640
ys = [800, 615, 430, 200]
# trunk
d.line((xm, ys[0], xm, ys[3]), fill=line, width=W)
# branch: leaves trunk at ys[0]..., rejoins at ys[2]
def curve(x0, y0, x1, y1, n=80):
    pts = []
    for i in range(n + 1):
        t = i / n
        s = t * t * (3 - 2 * t)
        pts.append((x0 + (x1 - x0) * s, y0 + (y1 - y0) * t))
    return pts
def stroke(pts, fill):
    r = W / 2
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        for k in range(8):
            x = x0 + (x1 - x0) * k / 8; y = y0 + (y1 - y0) * k / 8
            d.ellipse((x - r, y - r, x + r, y + r), fill=fill)
stroke(curve(xm, ys[0], xb, ys[1], 200), side)
stroke(curve(xb, ys[1], xm, ys[2], 200), side)
def node(x, y, r, fill, ring=None):
    if ring:
        d.ellipse((x - r, y - r, x + r, y + r), fill=ring)
        r2 = r - 34
        d.ellipse((x - r2, y - r2, x + r2, y + r2), fill=fill)
    else:
        d.ellipse((x - r, y - r, x + r, y + r), fill=fill)
node(xm, ys[0], 78, line)
node(xb, ys[1], 78, side)
node(xm, ys[2], 78, line)
# working copy @: hollow ring in accent
node(xm, ys[3], 92, (30, 40, 72, 255), ring=accent)
out = img.resize((256, 256), Image.LANCZOS)
out.save(sys.argv[1])
