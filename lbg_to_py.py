"""Convert a LiteBee Go .lbg project into a Python show file.

Usage: python lbg_to_py.py source.lbg destination.py
"""
import sys

from litebee.lbg import convert as _convert


def convert(src, dst):
    _convert(src, dst, import_line="from litebee_show import Show")


if __name__ == "__main__":
    convert(sys.argv[1], sys.argv[2])
