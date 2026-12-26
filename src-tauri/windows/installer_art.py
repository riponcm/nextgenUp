"""Draws the Windows installer artwork for NextGenUp (run from the repo root).

NSIS (the .exe installer):  sidebar 164x314 on the first and last page,
                            header 150x57 on the pages in between.
WiX  (the .msi installer):  dialog 493x312 and banner 493x58.
All are 24-bit BMP files, the only format both installers accept.
"""
import os, sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter

K = 4  # draw big, then scale down for smooth edges
FONTS = os.path.expanduser('~/Library/Fonts')
font = lambda name, px: ImageFont.truetype(os.path.join(FONTS, f'Inter-{name}.ttf'), px * K)
icon = Image.open('src-tauri/icons/icon.png').convert('RGBA')
BG, WHITE, MUTED, UP, INK = (8, 8, 13), (255, 255, 255), (150, 150, 172), (162, 155, 254), (24, 22, 40)


def wordmark(d, x, y, px, first, anchor='la'):
    f = font('Bold', px)
    w1 = d.textlength('NextGen', font=f); w2 = d.textlength('Up', font=f)
    if anchor == 'ma': x -= (w1 + w2) / 2
    d.text((x, y), 'NextGen', font=f, fill=first)
    d.text((x + w1, y), 'Up', font=f, fill=UP if first == WHITE else (108, 92, 231))
    return w1 + w2


def side_panel(w, h):
    im = Image.new('RGB', (w * K, h * K), BG)
    glow = Image.new('RGB', im.size, BG)
    g = ImageDraw.Draw(glow)
    g.ellipse([-60 * K, -90 * K, (w + 60) * K, 190 * K], fill=(58, 46, 140))
    g.ellipse([20 * K, (h - 60) * K, (w + 90) * K, (h + 90) * K], fill=(0, 70, 76))
    im = Image.blend(im, glow.filter(ImageFilter.GaussianBlur(46 * K)), 0.75)
    d = ImageDraw.Draw(im)
    size = 76 * K
    im.paste(icon.resize((size, size), Image.LANCZOS), ((w * K - size) // 2, 44 * K), icon.resize((size, size), Image.LANCZOS))
    wordmark(d, w * K / 2, 134 * K, 21, WHITE, 'ma')
    f = font('Medium', 10)
    for i, line in enumerate(['Free AI photo, audio', 'and video studio']):
        d.text((w * K / 2, (168 + i * 15) * K), line, font=f, fill=MUTED, anchor='ma')
    f = font('Regular', 9)
    for i, line in enumerate(['Runs on your computer.', 'Nothing is uploaded.']):
        d.text((w * K / 2, (h - 62 + i * 13) * K), line, font=f, fill=(120, 120, 144), anchor='ma')
    d.text((w * K / 2, (h - 24) * K), 'matily.org', font=font('SemiBold', 9), fill=UP, anchor='ma')
    return im


def save(im, w, h, name):
    im.resize((w, h), Image.LANCZOS).convert('RGB').save(f'src-tauri/windows/{name}.bmp')


save(side_panel(164, 314), 164, 314, 'installer-sidebar')

# Header: logo and name on white, for the top of the inner pages
im = Image.new('RGB', (150 * K, 57 * K), WHITE); d = ImageDraw.Draw(im)
s = 37 * K; ic = icon.resize((s, s), Image.LANCZOS); im.paste(ic, (8 * K, 10 * K), ic)
wordmark(d, 52 * K, 19 * K, 15, INK)
save(im, 150, 57, 'installer-header')

# MSI dialog: the same panel on the left, white where the installer writes
im = Image.new('RGB', (493 * K, 312 * K), WHITE); im.paste(side_panel(164, 312), (0, 0))
save(im, 493, 312, 'msi-dialog')

# MSI banner: white, logo at the right end
im = Image.new('RGB', (493 * K, 58 * K), WHITE)
s = 40 * K; ic = icon.resize((s, s), Image.LANCZOS); im.paste(ic, ((493 - 52) * K, 9 * K), ic)
save(im, 493, 58, 'msi-banner')

if len(sys.argv) > 1:   # a picture of the first installer page, to look at
    W, H = 497, 360
    page = Image.new('RGB', (W * 2, H * 2), (240, 240, 240)); d = ImageDraw.Draw(page)
    side = Image.open('src-tauri/windows/installer-sidebar.bmp').resize((328, 628), Image.LANCZOS)
    page.paste(side, (0, 0)); d.rectangle([328, 0, W * 2, 628], fill=WHITE)
    f = lambda n, px: ImageFont.truetype(os.path.join(FONTS, f'Inter-{n}.ttf'), px)
    d.text((360, 36), 'Welcome to NextGenUp Setup', font=f('Bold', 30), fill=(0, 0, 0))
    for i, line in enumerate(['Setup will guide you through the installation of', 'NextGenUp.', '', 'Click Next to continue.']):
        d.text((360, 110 + i * 32), line, font=f('Regular', 20), fill=(30, 30, 30))
    d.line([0, 628, W * 2, 628], fill=(190, 190, 190), width=2)
    for x, t in [(640, 'Next >'), (820, 'Cancel')]:
        d.rounded_rectangle([x, 656, x + 150, 700], 6, fill=(225, 225, 225), outline=(150, 150, 150))
        d.text((x + 75, 678), t, font=f('Regular', 19), fill=(0, 0, 0), anchor='mm')
    hd = Image.open('src-tauri/windows/installer-header.bmp').resize((300, 114), Image.LANCZOS)
    out = Image.new('RGB', (W * 2, H * 2 + 150), (20, 20, 28)); out.paste(page, (0, 0)); out.paste(hd, (20, H * 2 + 18))
    ImageDraw.Draw(out).text((340, H * 2 + 62), 'Header on the pages in between', font=f('Regular', 20), fill=(200, 200, 210))
    out.save(sys.argv[1])
