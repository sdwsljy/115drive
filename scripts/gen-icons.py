"""Generate the app icons (rounded gradient tile with the 115 wordmark)."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = [
    (ROOT / "packaging" / "115drive" / "ICON.PNG", 64),
    (ROOT / "packaging" / "115drive" / "ICON_256.PNG", 256),
    (ROOT / "packaging" / "115drive" / "app" / "ui" / "images" / "icon_64.png", 64),
    (ROOT / "packaging" / "115drive" / "app" / "ui" / "images" / "icon_256.png", 256),
]

FONT_CANDIDATES = [
    r"C:\Windows\Fonts\segoeuib.ttf",
    r"C:\Windows\Fonts\arialbd.ttf",
    r"C:\Windows\Fonts\msyhbd.ttc",
]


def font(size: int):
    for path in FONT_CANDIDATES:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    return ImageFont.load_default()


def gradient(size: int) -> Image.Image:
    img = Image.new("RGB", (size, size))
    top = (47, 111, 237)
    bottom = (122, 167, 255)
    for y in range(size):
        t = y / max(1, size - 1)
        color = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        for x in range(size):
            img.putpixel((x, y), color)
    return img


def make(size: int) -> Image.Image:
    scale = 4
    big = gradient(size * scale)
    mask = Image.new("L", (size * scale, size * scale), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, size * scale - 1, size * scale - 1),
        radius=int(size * scale * 0.22),
        fill=255,
    )
    tile = Image.new("RGBA", (size * scale, size * scale), (0, 0, 0, 0))
    tile.paste(big, (0, 0), mask)

    draw = ImageDraw.Draw(tile)
    f = font(int(size * scale * 0.42))
    text = "115"
    box = draw.textbbox((0, 0), text, font=f)
    x = (size * scale - (box[2] - box[0])) / 2 - box[0]
    y = (size * scale - (box[3] - box[1])) / 2 - box[1]
    draw.text((x, y), text, font=f, fill=(255, 255, 255, 255))

    return tile.resize((size, size), Image.LANCZOS)


for path, size in OUT:
    path.parent.mkdir(parents=True, exist_ok=True)
    make(size).save(path)
    print("wrote", path, size)
