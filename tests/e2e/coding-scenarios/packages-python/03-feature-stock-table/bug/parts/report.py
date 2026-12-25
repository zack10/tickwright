def total_quantity(rows):
    """How many pieces the rows hold together; each row is (code, name, quantity)."""
    return sum(quantity for _code, _name, quantity in rows)
