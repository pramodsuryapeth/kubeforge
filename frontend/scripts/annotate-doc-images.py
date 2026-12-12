"""Builds annotated crops of the real KubeForge screenshots for the docs.
Source images in public/docs/reference/ are only read, never modified."""
from PIL import Image, ImageDraw, ImageFont
import os, sys
ROOT = sys.argv[1]
SRC = os.path.join(ROOT, 'reference'); DST = os.path.join(ROOT, 'guide')
FONT = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 22)
ACCENT = (217, 119, 6)       # amber highlight
BADGE = (91, 33, 182)        # lavender/purple badge

def annotate(name, out, crop, marks, scale=1.0):
    im = Image.open(os.path.join(SRC, name)).convert('RGB').crop(crop)
    if scale != 1.0:
        im = im.resize((int(im.width * scale), int(im.height * scale)), Image.LANCZOS)
    ox, oy = crop[0], crop[1]
    over = Image.new('RGBA', im.size, (0, 0, 0, 0)); d = ImageDraw.Draw(over)
    S = lambda x, y: (int((x - ox) * scale), int((y - oy) * scale))
    for n, (box, badge_at) in enumerate(marks, 1):
        x1, y1 = S(box[0], box[1]); x2, y2 = S(box[2], box[3])
        d.rounded_rectangle((x1, y1, x2, y2), radius=8, outline=ACCENT + (255,), width=4, fill=ACCENT + (28,))
        bx, by = S(*badge_at) if badge_at else (x1, y1)
        r = 17
        d.ellipse((bx - r, by - r, bx + r, by + r), fill=BADGE + (255,), outline=(255, 255, 255, 255), width=3)
        t = str(n); w = d.textlength(t, font=FONT)
        d.text((bx - w / 2, by - 13), t, font=FONT, fill=(255, 255, 255, 255))
    im = Image.alpha_composite(im.convert('RGBA'), over).convert('RGB')
    im.save(os.path.join(DST, out), optimize=True)
    print(out, im.size)

# 1. Vault: add credential dialog
annotate('vault-add-credential.png', 'vault-add-credential-steps.png', (690, 200, 1170, 775), [
    ((722, 320, 1136, 390), (704, 356)),
    ((722, 394, 1136, 462), (704, 430)),
    ((722, 466, 1136, 534), (704, 502)),
    ((722, 540, 1136, 606), (704, 576)),
    ((722, 610, 1136, 680), (704, 646)),
    ((980, 692, 1136, 742), (1136, 692)),
], scale=1.25)

# 2. Hosts table on the project form
annotate('kubernetes-hosts.png', 'hosts-table-steps.png', (300, 660, 1815, 900), [
    ((316, 750, 460, 796), (458, 752)),
    ((544, 750, 702, 796), (700, 752)),
    ((794, 750, 874, 796), (872, 752)),
    ((1132, 750, 1266, 796), (1264, 752)),
    ((1349, 750, 1456, 796), (1454, 752)),
    ((1524, 750, 1618, 796), (1616, 752)),
    ((308, 858, 392, 886), (394, 860)),
])

# 3. Project page: three-step flow, nodes, activity log
annotate('project-kubernetes.png', 'project-flow-steps.png', (280, 90, 1835, 685), [
    ((292, 202, 777, 332), (769, 210)),
    ((815, 202, 1299, 332), (1291, 210)),
    ((1337, 202, 1822, 332), (1814, 210)),
    ((1162, 404, 1440, 528), (1432, 412)),
    ((292, 558, 1822, 672), (1814, 566)),
    ((440, 124, 625, 150), (650, 137)),
])

# 4. New project form: type, method, CNI, CIDRs, fully automatic
annotate('new-project.png', 'new-project-steps.png', (280, 60, 1835, 960), [
    ((290, 140, 1822, 310), (1814, 148)),
    ((1062, 568, 1806, 608), (1798, 570)),
    ((308, 646, 1052, 686), (1044, 648)),
    ((308, 722, 1806, 764), (1798, 724)),
    ((310, 908, 1806, 952), (1798, 910)),
])
