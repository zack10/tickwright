from unidecode import unidecode


def label_text(text):
    """The text as the label printer can print it: ASCII only."""
    return unidecode(text).strip()
