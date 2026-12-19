"""Stock levels and reordering."""


def reorder_list(stock, threshold, minimums=None):
    """SKUs whose quantity is below their reorder threshold, sorted.

    `minimums` maps a SKU to its own threshold, used instead of `threshold`;
    a SKU it names that is missing from `stock` counts as 0 in stock."""
    minimums = minimums or {}
    skus = set(stock) | set(minimums)
    return sorted(sku for sku in skus if stock.get(sku, 0) < minimums.get(sku, threshold))


def reserve(stock, sku, quantity):
    """Stock after reserving `quantity` of `sku`; refuses more than is available."""
    available = stock.get(sku, 0)
    if quantity > available:
        raise ValueError(f"only {available} of {sku} in stock")
    return {**stock, sku: available - quantity}
