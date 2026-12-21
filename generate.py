"""Renders the Aqari social posts listed in content.py into posts/.

python3 -I generate.py            # all posts
python3 -I generate.py 07 12      # only those numbers

Style: the app's own light theme (white, #172B4D headings, one #0066FF
accent), its Ionicons, and IBM Plex Sans Arabic. Everything needed is in
assets/, so this runs offline in any session.
"""
import json, os, sys
from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from content import POSTS  # noqa: E402

OUT = os.path.join(HERE, "posts")
os.makedirs(OUT, exist_ok=True)
GLYPHS = json.load(open(os.path.join(HERE, "assets/icons/Ionicons.json")))

K = 2                     # drawn at 2x, scaled down for smooth edges
S = 1080 * K
M = 72 * K

WHITE = (255, 255, 255)
HEADING = (23, 43, 77)
MUTED = (110, 119, 135)
BORDER = (232, 236, 242)
TINT = (234, 241, 255)
BLUE = (0, 102, 255)
WA = (37, 211, 102)
RED = (230, 57, 92)
BUBBLE = (238, 241, 245)
SOFTW = (220, 232, 255)

_fonts = {}


def f(w, size):
    key = (w, size)
    if key not in _fonts:
        _fonts[key] = ImageFont.truetype(os.path.join(HERE, f"assets/fonts/IBMPlexSansArabic-{w}.ttf"), int(size * K))
    return _fonts[key]


def tw(d, t, fnt):
    return d.textlength(t, font=fnt, direction="rtl", language="ar")


def rtext(d, rx, y, t, fnt, fill):
    d.text((rx - tw(d, t, fnt), y), t, font=fnt, fill=fill, direction="rtl", language="ar")


def ctext(d, cx, y, t, fnt, fill):
    d.text((cx - tw(d, t, fnt) / 2, y), t, font=fnt, fill=fill, direction="rtl", language="ar")


def ltr(d, x, y, t, fnt, fill):
    d.text((x, y), t, font=fnt, fill=fill)


def wrap(d, t, fnt, maxw):
    lines, cur = [], ""
    for w in t.split():
        trial = (cur + " " + w).strip()
        if tw(d, trial, fnt) <= maxw:
            cur = trial
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def glyph(d, name, cx, cy, size, fill):
    fnt = ImageFont.truetype(os.path.join(HERE, "assets/icons/Ionicons.ttf"), int(size * K))
    ch = chr(GLYPHS[name])
    box = d.textbbox((0, 0), ch, font=fnt)
    d.text((cx - (box[0] + box[2]) / 2, cy - (box[1] + box[3]) / 2), ch, font=fnt, fill=fill)


def shadow(img, box, radius, blur=28, dy=14, alpha=38):
    sh = Image.new("RGBA", img.size, HEADING + (0,))
    ImageDraw.Draw(sh).rounded_rectangle([box[0], box[1] + dy * K, box[2], box[3] + dy * K], radius, fill=HEADING + (alpha,))
    img.alpha_composite(sh.filter(ImageFilter.GaussianBlur(blur * K)))


def card(img, box, radius=36, fill=WHITE, outline=BORDER):
    shadow(img, box, radius * K)
    ImageDraw.Draw(img).rounded_rectangle(box, radius * K, fill=fill, outline=outline, width=2 * K if outline else 0)
    return ImageDraw.Draw(img)


def icon_img(size):
    im = Image.open(os.path.join(HERE, "assets/icon.png")).convert("RGBA").resize((size, size), Image.LANCZOS)
    mk = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mk).rounded_rectangle([0, 0, size - 1, size - 1], int(size * 0.24), fill=255)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(im, (0, 0), mk)
    return out


def base(dark=False):
    if dark:
        img = Image.new("RGBA", (S, S))
        d = ImageDraw.Draw(img)
        for y in range(S):
            t = y / S
            d.line([(0, y), (S, y)], fill=(int(8 * t), int(110 - 36 * t), int(255 - 28 * t), 255))
        blob = Image.new("RGBA", (S, S), (255, 255, 255, 0))
        ImageDraw.Draw(blob).ellipse([-500, -700, 1300, 900], fill=(255, 255, 255, 34))
        img.alpha_composite(blob.filter(ImageFilter.GaussianBlur(120)))
        return img
    img = Image.new("RGBA", (S, S), WHITE + (255,))
    blob = Image.new("RGBA", (S, S), TINT + (0,))
    ImageDraw.Draw(blob).ellipse([-700, -700, 900, 900], fill=TINT + (255,))
    ImageDraw.Draw(blob).ellipse([1300, 1400, 2800, 2900], fill=TINT + (255,))
    img.alpha_composite(blob.filter(ImageFilter.GaussianBlur(150)))
    return img


def header(img, chip=None, dark=False):
    d = ImageDraw.Draw(img)
    if dark:
        d.rounded_rectangle([S - M - 64 * K, 52 * K, S - M + 4 * K, 120 * K], 18 * K, fill=WHITE)
    img.alpha_composite(icon_img(60 * K), (S - M - 60 * K, 56 * K))
    d = ImageDraw.Draw(img)
    rtext(d, S - M - 78 * K, 62 * K, "عقاري", f("Bold", 38), WHITE if dark else HEADING)
    if chip:
        fnt = f("SemiBold", 26)
        w = tw(d, chip, fnt) + 44 * K
        ov = Image.new("RGBA", img.size, (255, 255, 255, 0))
        ImageDraw.Draw(ov).rounded_rectangle([M, 62 * K, M + w, 112 * K], 25 * K,
                                             fill=(255, 255, 255, 46) if dark else TINT + (255,))
        img.alpha_composite(ov)
        d = ImageDraw.Draw(img)
        d.text((M + 22 * K, 66 * K), chip, font=fnt, fill=WHITE if dark else BLUE, direction="rtl", language="ar")


def copy(img, y, title, sub, dark=False, size=66):
    d = ImageDraw.Draw(img)
    fnt = f("Bold", size)
    for ln in wrap(d, title, fnt, S - 2 * M):
        rtext(d, S - M, y, ln, fnt, WHITE if dark else HEADING)
        y += int(size * 1.38 * K)
    y += 6 * K
    sf = f("Regular", 34)
    for ln in wrap(d, sub, sf, S - 2 * M):
        rtext(d, S - M, y, ln, sf, SOFTW if dark else MUTED)
        y += 52 * K


def footer(img, dark=False):
    d = ImageDraw.Draw(img)
    y = S - 86 * K
    if not dark:
        d.line([(M, y - 26 * K), (S - M, y - 26 * K)], fill=BORDER, width=2 * K)
    ltr(d, M, y, "lyaqari.netlify.app/download", f("SemiBold", 26), SOFTW if dark else BLUE)
    rtext(d, S - M, y - 2 * K, "حمّل التطبيق مجانًا", f("SemiBold", 28), WHITE if dark else HEADING)


def price_pin(d, cx, cy, text, selected=False):
    fnt = f("Bold", 25)
    w = d.textlength(text, font=fnt) + 40 * K
    h = 52 * K
    d.rounded_rectangle([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], 26 * K,
                        fill=BLUE if selected else WHITE, outline=BLUE, width=3 * K)
    d.text((cx - d.textlength(text, font=fnt) / 2, cy - 19 * K), text, font=fnt, fill=WHITE if selected else BLUE)


def rows(img, y0, items, row_h=104, gap=20, icon_fill=TINT, icon_color=BLUE, numbered=False, size=36):
    y = y0
    for i, (name, label) in enumerate(items):
        box = [M, y, S - M, y + row_h * K]
        d = card(img, box, radius=28)
        cy = y + row_h * K / 2
        d.ellipse([box[2] - 92 * K, cy - 34 * K, box[2] - 24 * K, cy + 34 * K], fill=icon_fill)
        if numbered:
            nf = f("Bold", 32)
            n = str(i + 1)
            d.text((box[2] - 58 * K - d.textlength(n, font=nf) / 2, cy - 26 * K), n, font=nf, fill=icon_color)
        else:
            glyph(d, name, box[2] - 58 * K, cy, 36, icon_color)
        lf = f("SemiBold", size)
        rtext(d, box[2] - 116 * K, cy - size * 0.78 * K, label, lf, HEADING)
        y += (row_h + gap) * K
    return y


# ── illustrations ─────────────────────────────────────────────────────────
def ill_map(img):
    box = [M, 160 * K, S - M, 640 * K]
    shadow(img, box, 40 * K)
    w, h = box[2] - box[0], box[3] - box[1]
    mp = Image.new("RGBA", (w, h), (238, 242, 247, 255))
    md = ImageDraw.Draw(mp)
    md.polygon([(0, 0), (w * 0.62, 0), (w * 0.4, h * 0.2), (0, h * 0.3)], fill=(204, 226, 255))
    md.rounded_rectangle([w * 0.62, h * 0.56, w * 0.86, h * 0.86], 30 * K, fill=(214, 238, 216))
    for (a, b, t) in [((0, h * .46), (w, h * .30), 26), ((w * .30, 0), (w * .46, h), 22), ((0, h * .80), (w, h * .66), 16),
                      ((w * .70, 0), (w * .82, h), 14), ((0, h * .14), (w, h * .96), 10)]:
        md.line([a, b], fill=WHITE, width=t * K)
    for (px, py, t, sel) in [(.22, .52, "320,000", False), (.52, .30, "185,000", False), (.74, .46, "450,000", True),
                             (.36, .80, "95,000", False), (.86, .20, "270,000", False)]:
        price_pin(md, w * px, h * py, t, sel)
    mk = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mk).rounded_rectangle([0, 0, w - 1, h - 1], 40 * K, fill=255)
    img.paste(mp, (box[0], box[1]), mk)


def ill_contact(img):
    d = card(img, [M, 180 * K, S - M, 600 * K])
    cx = S // 2
    d.ellipse([cx - 62 * K, 214 * K, cx + 62 * K, 338 * K], fill=TINT)
    glyph(d, "person", cx, 276 * K, 66, BLUE)
    ctext(d, cx, 350 * K, "المالك", f("Bold", 36), HEADING)
    bw, bh, gap, y0 = 330 * K, 110 * K, 28 * K, 450 * K
    for i, (label, name, col) in enumerate([("اتصال", "call", BLUE), ("واتساب", "logo-whatsapp", WA)]):
        x1 = cx + (bw + gap / 2) - i * (bw + gap)
        x0 = x1 - bw
        d.rounded_rectangle([x0, y0, x1, y0 + bh], 30 * K, fill=col)
        fnt = f("Bold", 38)
        sx = (x0 + x1) / 2 + (tw(d, label, fnt) + 60 * K) / 2
        glyph(d, name, sx - 22 * K, y0 + bh / 2, 42, WHITE)
        rtext(d, sx - 60 * K, y0 + 24 * K, label, fnt, WHITE)


def ill_steps(img):
    gap = 24 * K
    cw = (S - 2 * M - 2 * gap) // 3
    y0, y1 = 190 * K, 570 * K
    for i, (name, label) in enumerate([("camera", "حط الصور"), ("pricetag", "اكتب السعر"), ("location", "حدد الموقع")]):
        x1 = S - M - i * (cw + gap)
        x0 = x1 - cw
        d = card(img, [x0, y0, x1, y1], radius=32)
        cx = (x0 + x1) // 2
        d.ellipse([cx - 70 * K, y0 + 70 * K, cx + 70 * K, y0 + 210 * K], fill=TINT)
        glyph(d, name, cx, y0 + 140 * K, 72, BLUE)
        d.ellipse([x1 - 62 * K, y0 + 18 * K, x1 - 18 * K, y0 + 62 * K], fill=BLUE)
        nf = f("Bold", 26)
        d.text((x1 - 40 * K - d.textlength(str(i + 1), font=nf) / 2, y0 + 20 * K), str(i + 1), font=nf, fill=WHITE)
        ctext(d, cx, y0 + 262 * K, label, f("Bold", 34), HEADING)


def ill_alerts(img):
    y = 180 * K
    for i, s in enumerate(["شقة للإيجار في مدينتك", "أرض للبيع في مدينتك", "فيلا للبيع في مدينتك"]):
        inset = i * 34 * K
        box = [M + inset, y, S - M - inset, y + 128 * K]
        d = card(img, box, radius=30)
        ix = box[2] - 74 * K
        d.rounded_rectangle([ix - 44 * K, y + 20 * K, ix + 44 * K, y + 108 * K], 22 * K, fill=BLUE)
        glyph(d, "notifications", ix, y + 64 * K, 48, WHITE)
        rtext(d, ix - 68 * K, y + 22 * K, "عقار جديد", f("Bold", 32), HEADING)
        rtext(d, ix - 68 * K, y + 70 * K, s, f("Regular", 28), MUTED)
        y += 150 * K


def ill_trust(img):
    d = ImageDraw.Draw(img)
    cx = S - M - 190 * K
    d.ellipse([cx - 170 * K, 210 * K, cx + 170 * K, 550 * K], fill=TINT)
    glyph(d, "shield-checkmark", cx, 380 * K, 210, BLUE)
    y = 216 * K
    for label in ["كل إعلان يتراجع قبل النشر", "بلّغ على أي إعلان بضغطة", "احظر أي بايع مزعج"]:
        box = [M, y, S - M - 400 * K, y + 96 * K]
        d = card(img, box, radius=26)
        glyph(d, "checkmark-circle", box[2] - 50 * K, y + 48 * K, 46, BLUE)
        rtext(d, box[2] - 90 * K, y + 22 * K, label, f("SemiBold", 28), HEADING)
        y += 118 * K


def ill_zero(img):
    d = ImageDraw.Draw(img)
    d.text((M - 10 * K, 150 * K), "0", font=f("Bold", 330), fill=WHITE)
    rtext(d, S - M, 230 * K, "عمولة", f("Bold", 120), WHITE)
    rtext(d, S - M, 420 * K, "على البيع والإيجار", f("SemiBold", 44), SOFTW)


def ill_favourites(img):
    y = 190 * K
    for name, t, s in [("business", "شقة للإيجار", "3 غرف • الدور الثاني"), ("home", "فيلا للبيع", "دورين وملحق"), ("map", "أرض للبيع", "على طريق رئيسي")]:
        box = [M, y, S - M, y + 124 * K]
        d = card(img, box, radius=30)
        ix = box[2] - 72 * K
        d.rounded_rectangle([ix - 44 * K, y + 18 * K, ix + 44 * K, y + 106 * K], 22 * K, fill=TINT)
        glyph(d, name, ix, y + 62 * K, 46, BLUE)
        rtext(d, ix - 68 * K, y + 20 * K, t, f("Bold", 32), HEADING)
        rtext(d, ix - 68 * K, y + 68 * K, s, f("Regular", 26), MUTED)
        glyph(d, "heart", box[0] + 64 * K, y + 62 * K, 46, RED)
        y += 146 * K


def ill_search(img):
    box = [M, 190 * K, S - M, 296 * K]
    d = card(img, box, radius=53)
    glyph(d, "search", box[2] - 60 * K, 243 * K, 44, BLUE)
    rtext(d, box[2] - 104 * K, 216 * K, "ابحث عن عقار...", f("Regular", 32), MUTED)
    seg = [M, 326 * K, S - M, 424 * K]
    d.rounded_rectangle(seg, 30 * K, fill=TINT)
    half = (seg[2] - seg[0]) // 2
    d.rounded_rectangle([seg[0] + half + 8 * K, seg[1] + 8 * K, seg[2] - 8 * K, seg[3] - 8 * K], 24 * K, fill=BLUE)
    ctext(d, seg[0] + half * 1.5, seg[1] + 22 * K, "للبيع", f("Bold", 32), WHITE)
    ctext(d, seg[0] + half * 0.5, seg[1] + 22 * K, "للإيجار", f("Bold", 32), HEADING)
    chips(d, 456 * K, ["طرابلس", "بنغازي", "مصراتة", "سبها", "الزاوية", "الخمس", "زليتن"], first_on=True)


def chips(d, y, labels, first_on=False, fnt=None):
    fnt = fnt or f("SemiBold", 30)
    x = S - M
    for i, c in enumerate(labels):
        w = tw(d, c, fnt) + 56 * K
        if x - w < M:
            x, y = S - M, y + 86 * K
        on = first_on and i == 0
        d.rounded_rectangle([x - w, y, x, y + 68 * K], 34 * K, fill=BLUE if on else WHITE,
                            outline=BLUE if on else BORDER, width=2 * K)
        rtext(d, x - 28 * K, y + 12 * K, c, fnt, WHITE if on else HEADING)
        x -= w + 16 * K


def ill_types(img):
    items = [("business", "شقة"), ("home", "فيلا"), ("map", "أرض"), ("briefcase", "مكتب"),
             ("storefront", "محل تجاري"), ("umbrella", "استراحات"), ("construct", "نص تشطيب"), ("search", "وأكثر")]
    cols, gap = 4, 22 * K
    cw = (S - 2 * M - (cols - 1) * gap) // cols
    ch = 200 * K
    for i, (name, lab) in enumerate(items):
        r, c = divmod(i, cols)
        x1 = S - M - c * (cw + gap)
        x0 = x1 - cw
        y0 = 170 * K + r * (ch + gap)
        last = i == len(items) - 1
        d = card(img, [x0, y0, x1, y0 + ch], radius=28, fill=BLUE if last else WHITE, outline=None if last else BORDER)
        cxx = (x0 + x1) / 2
        if not last:
            d.ellipse([cxx - 46 * K, y0 + 28 * K, cxx + 46 * K, y0 + 120 * K], fill=TINT)
        glyph(d, name, cxx, y0 + 74 * K, 50, WHITE if last else BLUE)
        ctext(d, cxx, y0 + 134 * K, lab, f("Bold", 30), WHITE if last else HEADING)


def ill_before_after(img):
    gap = 26 * K
    cw = (S - 2 * M - gap) // 2
    y0, y1 = 170 * K, 620 * K
    rx1, rx0 = S - M, S - M - cw
    d = card(img, [rx0, y0, rx1, y1], radius=32)
    ctext(d, (rx0 + rx1) / 2, y0 + 26 * K, "المجموعات", f("Bold", 32), MUTED)
    by = y0 + 100 * K
    for t in ["بكم؟", "وين بالضبط؟", "متابع", "متابع", "الرقم خاص لو سمحت"]:
        fnt = f("SemiBold", 26)
        w = tw(d, t, fnt) + 40 * K
        d.rounded_rectangle([rx1 - 30 * K - w, by, rx1 - 30 * K, by + 52 * K], 26 * K, fill=BUBBLE)
        rtext(d, rx1 - 50 * K, by + 8 * K, t, fnt, MUTED)
        by += 64 * K
    lx0, lx1 = M, M + cw
    d = card(img, [lx0, y0, lx1, y1], radius=32, outline=BLUE)
    ctext(d, (lx0 + lx1) / 2, y0 + 26 * K, "عقاري", f("Bold", 32), BLUE)
    price_pin(d, (lx0 + lx1) / 2, y0 + 140 * K, "185,000", True)
    ry = y0 + 210 * K
    for name, lab in [("pricetag", "السعر واضح"), ("location", "الموقع على الخريطة"), ("call", "رقم المالك مباشرة")]:
        glyph(d, name, lx1 - 50 * K, ry + 24 * K, 34, BLUE)
        rtext(d, lx1 - 84 * K, ry + 4 * K, lab, f("SemiBold", 28), HEADING)
        ry += 70 * K


def ill_share(img):
    box = [M + 120 * K, 180 * K, S - M, 600 * K]
    d = card(img, box, radius=36)
    pv = [box[0] + 20 * K, box[1] + 20 * K, box[2] - 20 * K, box[1] + 240 * K]
    d.rounded_rectangle(pv, 26 * K, fill=BLUE)
    glyph(d, "business", (pv[0] + pv[2]) / 2, (pv[1] + pv[3]) / 2, 130, WHITE)
    rtext(d, box[2] - 36 * K, pv[3] + 20 * K, "شقة للإيجار – حي الأندلس", f("Bold", 32), HEADING)
    ltr(d, box[0] + 36 * K, pv[3] + 80 * K, "lyaqari.netlify.app/l/...", f("SemiBold", 26), BLUE)
    glyph(d, "link", box[2] - 52 * K, pv[3] + 100 * K, 34, BLUE)
    cx, cy = M + 70 * K, 520 * K
    d.ellipse([cx - 70 * K, cy - 70 * K, cx + 70 * K, cy + 70 * K], fill=WA)
    glyph(d, "logo-whatsapp", cx, cy, 72, WHITE)


def ill_renewal(img):
    ov = Image.new("RGBA", img.size, (255, 255, 255, 0))
    ImageDraw.Draw(ov).rounded_rectangle([M, 180 * K, S - M, 560 * K], 40 * K, fill=(255, 255, 255, 40))
    img.alpha_composite(ov)
    d = ImageDraw.Draw(img)
    d.text((M + 60 * K, 230 * K), "30", font=f("Bold", 200), fill=WHITE)
    rtext(d, S - M - 60 * K, 250 * K, "يوم ظهور", f("Bold", 64), WHITE)
    rtext(d, S - M - 60 * K, 350 * K, "لكل إعلان", f("SemiBold", 40), SOFTW)
    pill = [S - M - 480 * K, 440 * K, S - M - 60 * K, 516 * K]
    d.rounded_rectangle(pill, 38 * K, fill=WHITE)
    glyph(d, "refresh", pill[2] - 44 * K, (pill[1] + pill[3]) / 2, 36, BLUE)
    rtext(d, pill[2] - 80 * K, pill[1] + 14 * K, "والتجديد مجاني", f("Bold", 34), BLUE)


def ill_cities(img):
    d = ImageDraw.Draw(img)
    fnt = f("Bold", 38)
    x, y = S - M, 190 * K
    cities = ["طرابلس", "بنغازي", "مصراتة", "سبها", "الزاوية", "الخمس", "زليتن"]
    for c in cities:
        w = tw(d, c, fnt) + 110 * K
        if x - w < M:
            x, y = S - M, y + 110 * K
        d.rounded_rectangle([x - w, y, x, y + 88 * K], 44 * K, fill=WHITE)
        glyph(d, "location", x - 42 * K, y + 44 * K, 34, BLUE)
        rtext(d, x - 72 * K, y + 14 * K, c, fnt, HEADING)
        x -= w + 18 * K


def ill_brand(img):
    logo = Image.open(os.path.join(HERE, "assets/splash-logo.png")).convert("RGBA").resize((400 * K, 400 * K), Image.LANCZOS)
    img.alpha_composite(logo, ((S - 400 * K) // 2, 130 * K))


ILLUSTRATIONS = {
    "map": ill_map, "contact": ill_contact, "steps": ill_steps, "alerts": ill_alerts, "trust": ill_trust,
    "zero": ill_zero, "favourites": ill_favourites, "search": ill_search, "types": ill_types,
    "before_after": ill_before_after, "share": ill_share, "renewal": ill_renewal, "cities": ill_cities,
}


# ── layouts ───────────────────────────────────────────────────────────────
def render_feature(p):
    dark = p.get("dark", False)
    img = base(dark)
    header(img, p.get("chip"), dark)
    ILLUSTRATIONS[p["art"]](img)
    copy(img, p.get("text_y", 680) * K, p["title"], p["sub"], dark, p.get("size", 66))
    footer(img, dark)
    return img


def render_tip(p):
    img = base()
    header(img, p.get("chip", "نصيحة"))
    d = ImageDraw.Draw(img)
    y = 160 * K
    for ln in wrap(d, p["title"], f("Bold", 60), S - 2 * M):
        rtext(d, S - M, y, ln, f("Bold", 60), HEADING)
        y += 84 * K
    n = len(p["items"])
    row = 104 if n <= 4 else 92
    rows(img, y + 24 * K, [("", it) for it in p["items"]], row_h=row, gap=18, numbered=True,
         icon_fill=(253, 232, 235) if p.get("warn") else TINT, icon_color=RED if p.get("warn") else BLUE,
         size=34 if n <= 4 else 32)
    footer(img)
    return img


def render_question(p):
    img = base(dark=True)
    header(img, p.get("chip", "سؤال"), dark=True)
    d = ImageDraw.Draw(img)
    ov = Image.new("RGBA", img.size, (255, 255, 255, 0))
    ImageDraw.Draw(ov).text((M - 10 * K, 120 * K), "؟", font=f("Bold", 400), fill=(255, 255, 255, 70), direction="rtl", language="ar")
    img.alpha_composite(ov)
    copy(img, 520 * K, p["title"], p["sub"], dark=True, size=76)
    footer(img, dark=True)
    return img


def render_poll(p):
    img = base()
    header(img, "صوّت")
    d = ImageDraw.Draw(img)
    y = 160 * K
    for ln in wrap(d, p["title"], f("Bold", 70), S - 2 * M):
        rtext(d, S - M, y, ln, f("Bold", 70), HEADING)
        y += 96 * K
    top, h = y + 40 * K, 380 * K
    half = (S - 2 * M - 24 * K) // 2
    for x, bgc, num, label in [(S - M - half, BLUE, "1", p["a"]), (M, HEADING, "2", p["b"])]:
        d.rounded_rectangle([x, top, x + half, top + h], 36 * K, fill=bgc)
        nf = f("Bold", 140)
        d.text((x + half / 2 - d.textlength(num, font=nf) / 2, top + 30 * K), num, font=nf, fill=(255, 205, 90))
        ly = top + 230 * K
        for ln in wrap(d, label, f("Bold", 42), half - 50 * K):
            ctext(d, x + half / 2, ly, ln, f("Bold", 42), WHITE)
            ly += 58 * K
    ctext(d, S / 2, top + h + 28 * K, "اكتب رقم اختيارك في التعليقات", f("SemiBold", 32), MUTED)
    footer(img)
    return img


def render_brand(p):
    img = base(dark=True)
    ill_brand(img)
    d = ImageDraw.Draw(img)
    ctext(d, S / 2, 590 * K, "بيتك القادم،", f("Bold", 82), WHITE)
    ctext(d, S / 2, 700 * K, "أقرب مما تتوقع", f("Bold", 82), WHITE)
    ctext(d, S / 2, 836 * K, "شقق، فلل، وأراضي للبيع والإيجار في ليبيا", f("Regular", 36), SOFTW)
    ctext(d, S / 2, 968 * K, "lyaqari.netlify.app/download", f("SemiBold", 28), SOFTW)
    return img


RENDER = {"feature": render_feature, "tip": render_tip, "question": render_question,
          "poll": render_poll, "brand": render_brand}


def main():
    only = set(sys.argv[1:])
    for p in POSTS:
        if only and p["id"] not in only:
            continue
        img = RENDER[p["type"]](p)
        path = os.path.join(OUT, f"{p['id']}.jpg")
        img.convert("RGB").resize((1080, 1080), Image.LANCZOS).save(path, quality=93)
        print(path)


if __name__ == "__main__":
    main()
