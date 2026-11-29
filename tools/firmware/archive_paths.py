"""Resolve archive output paths against a canonical extraction root."""


def output_path(root, name):
    target = (root / name).resolve()
    if not target.is_relative_to(root):
        raise ValueError(f"Путь записи за пределами каталога вывода: {name}")
    return target
