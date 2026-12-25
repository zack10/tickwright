from tabulate import tabulate


def total_quantity(rows):
    """How many pieces the rows hold together; each row is (code, name, quantity)."""
    return sum(quantity for _code, _name, quantity in rows)


def stock_table(rows):
    """The rows as a Markdown table, every value exactly as it is stored."""
    return tabulate(rows, headers=["Code", "Name", "Quantity"], tablefmt="github", disable_numparse=True)
