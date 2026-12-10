"""Verify recorded app UI labels, totals and action targets on the candidate runtime."""

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MAKERS = ("Maker A Sweets (sandbox)", "Maker B Bakery (sandbox)")


def read(name):
    return json.loads((ROOT / (name + ".json")).read_text(encoding="utf-8"))


for locale, screen, action, charged, uncharged, confirmed, declined in (
    ("en", "Your requests", "Order", "Charged", "Not charged", "Confirmed", "Declined by the maker"),
    ("ar", "طلباتك", "الطلب", "تم خصم", "لم يُخصم أي مبلغ", "تم التأكيد", "رفض الصانع الطلب"),
):
    empty = [node["text"] for node in read(f"native-{locale}-empty-basket")]
    assert ("Your basket is empty." if locale == "en" else "سلتك فارغة.") in empty
    for path in ("normal", "deep-link"):
        name = f"native-{locale}-empty-{path}"
        nodes = read(name)
        text = [node["text"] for node in nodes]
        buttons = [node["text"] for node in nodes if node["class"] == "android.widget.Button" and node["enabled"] == "true"]
        assert screen in text and not any("Unknown maker" in value or "صانع غير معروف" in value for value in text)
        assert all(text.count(maker) == 1 and buttons.count(f"{action} {maker}") == 1 for maker in MAKERS)
        starts = [text.index(maker) for maker in MAKERS]
        maker_a, maker_b = text[starts[0]:starts[1]], text[starts[1]:]
        assert confirmed in maker_a and any(value.startswith(charged) and "19.08" in value for value in maker_a)
        assert declined in maker_b and uncharged in maker_b and any("15.90" in value for value in maker_b)
        print(f"PASS {name}")

for name, order in (
    ("native-en-empty-order-a", "583091fa-27ca-4733-9ff2-7d5c927b7e7b"),
    ("native-ar-empty-order-b", "d7a53f93-d178-4b6e-8cd9-b4dfa8b719f1"),
):
    assert any(order in node["text"] for node in read(name))
    print(f"PASS {name} opened {order}")
