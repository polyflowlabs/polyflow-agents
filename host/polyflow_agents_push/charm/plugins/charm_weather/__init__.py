"""A `weather` tool for the charm profile (docs/charm.md §5.1).

Kept apart from the push plugin so that only the profile the watch talks to
gets it, and without that plugin's hooks.
"""

from __future__ import annotations

from typing import Any

from .weather import SCHEMA, weather


def register(ctx: Any) -> None:
    ctx.register_tool(
        name="weather",
        toolset="charm_weather",
        schema=SCHEMA,
        handler=weather,
        description=SCHEMA["description"],
        emoji="🌤️",
    )
