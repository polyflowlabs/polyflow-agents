#!/opt/hermes/.venv/bin/python
"""Pairing phones, from inside the agent's container. `polyflow-host` calls this.

    polyflow-phone code [label]   a code one phone can trade for its token
    polyflow-phone qr             draw the link given on standard input
    polyflow-phone list           paired phones
    polyflow-phone forget <id>    turn one away
"""
from __future__ import annotations

import sys

sys.path.insert(0, "/opt/data/plugins")


def main(argv: list[str]) -> int:
    command = argv[0] if argv else ""
    if command == "qr":
        import qrcode

        drawing = qrcode.QRCode(border=2, error_correction=qrcode.constants.ERROR_CORRECT_L)
        drawing.add_data(sys.stdin.read().strip())
        drawing.print_ascii(out=sys.stdout, invert=True)
        return 0

    from polyflow_agents_push import pairing

    if command == "code":
        print(pairing.new_code(" ".join(argv[1:])))
    elif command == "list":
        for phone in pairing.phones():
            print(f"{phone['id']}  {phone['label']}")
    elif command == "forget" and len(argv) == 2:
        if not pairing.forget(argv[1]):
            print(f"no phone is paired as {argv[1]}", file=sys.stderr)
            return 1
    else:
        print(__doc__, file=sys.stderr)
        return 2

    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
